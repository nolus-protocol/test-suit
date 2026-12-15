import type { CosmWasmClient } from '@cosmjs/cosmwasm';
import { NolusClient } from '../util/nolus';
import type { NolusWallet } from '../util/nolus';
import NODE_ENDPOINT, { createWallet, getUser1Wallet } from '../util/clients';
import { customFees } from '../util/utils';
import { sendInitExecuteFeeTokens } from '../util/transfer';
import {
  balanceOf,
  getLeaseObligations,
  openedLoan,
} from '../util/smart-contracts/getters';
import { runOrSkip } from '../util/testingRules';
import {
  closeOwnedPositions,
  collateralWorth,
  getLoanCollateralCurrency,
  getLoanConfig,
  LOAN_COLLATERAL_IN_MIN_ASSETS,
  openLoan,
  returnAmountToTheMainAccount,
  waitLeaseInProgressToBeNull,
  waitLeaseOpeningProcess,
} from '../util/smart-contracts/actions/borrower';
import {
  currencyPriceObjToNumbers,
  currencyTicker_To_IBC,
} from '../util/smart-contracts/calculations';
import { Lease, Leaser, Lpp, Oracle } from '../util/contracts';

runOrSkip(process.env.TEST_BORROWER as string)(
  'Borrower tests - Close loan',
  () => {
    let userWithBalanceWallet: NolusWallet;
    let borrowerWallet: NolusWallet;
    let unauthorizedWallet: NolusWallet;
    let lppCurrencyToIBC: string;
    let collateralCurrency: string;
    let collateralCurrencyToIBC: string;
    let oracleInstance: Oracle;
    let leaserInstance: Leaser;
    let leaseInstance: Lease;
    let leaseAddress: string;
    let cosm: CosmWasmClient;
    let minAsset: number;
    let maxCloseSlippagePercent: number;

    const leaserContractAddress = process.env.LEASER_ADDRESS as string;
    const oracleContractAddress = process.env.ORACLE_ADDRESS as string;
    const lppContractAddress = process.env.LPP_ADDRESS as string;

    // A third of the collateral: the sale clears the DEX floor, the rest stays above "min_asset",
    // and the proceeds stay below the principal, so all of them go to repay it.
    const partialCloseInMinAssets = LOAN_COLLATERAL_IN_MIN_ASSETS / 3;

    async function collateralPriceBand() {
      return currencyPriceObjToNumbers(
        await oracleInstance.getBasePrice(collateralCurrency),
        maxCloseSlippagePercent,
      );
    }

    beforeAll(async () => {
      NolusClient.setInstance(NODE_ENDPOINT);
      cosm = await NolusClient.getInstance().getCosmWasmClient();

      userWithBalanceWallet = await getUser1Wallet();
      borrowerWallet = await createWallet();
      unauthorizedWallet = await createWallet();

      oracleInstance = new Oracle(cosm, oracleContractAddress);
      leaserInstance = new Leaser(cosm, leaserContractAddress);
      const lppInstance = new Lpp(cosm, lppContractAddress);

      lppCurrencyToIBC = await currencyTicker_To_IBC(
        process.env.LPP_BASE_CURRENCY as string,
      );
      collateralCurrency = await getLoanCollateralCurrency(oracleInstance);
      collateralCurrencyToIBC = await currencyTicker_To_IBC(collateralCurrency);

      expect(lppCurrencyToIBC).not.toBe('');
      expect(collateralCurrencyToIBC).not.toBe('');

      minAsset = +(await getLoanConfig(leaserInstance)).position_spec.min_asset
        .amount;

      // The protocol's own bound on how far a close may land from the oracle price, in permille.
      maxCloseSlippagePercent =
        +(await leaserInstance.getLeaserConfig()).config.lease_config
          .max_slippages.close / 10;

      leaseAddress = await openLoan(
        leaserInstance,
        lppInstance,
        await collateralWorth(
          oracleInstance,
          collateralCurrency,
          minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS,
        ),
        borrowerWallet,
      );
      leaseInstance = new Lease(cosm, leaseAddress);

      console.log('Loan address: ', leaseAddress);

      expect(await waitLeaseOpeningProcess(leaseInstance)).toBe(undefined);
    });

    afterAll(async () => {
      await closeOwnedPositions(leaserInstance, borrowerWallet);
    });

    test('an unauthorized user tries to close the loan - should produce an error', async () => {
      const loanAmountBefore = (await openedLoan(leaseInstance)).amount;

      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        unauthorizedWallet.address as string,
      );

      const result = () =>
        leaseInstance.closePositionLease(unauthorizedWallet, customFees.exec);

      await expect(result).rejects.toThrow('Unauthorized access!');

      expect((await openedLoan(leaseInstance)).amount).toEqual(
        loanAmountBefore,
      );
    });

    test('the borrower closes part of the loan - the collateral falls by the sold amount and the proceeds repay the principal', async () => {
      const loanStateBefore = await openedLoan(leaseInstance);
      const obligationsBefore = getLeaseObligations(loanStateBefore, true);
      const borrowerBalanceBefore_LPN = await balanceOf(
        borrowerWallet,
        lppCurrencyToIBC,
      );
      const borrowerBalanceBefore_C = await balanceOf(
        borrowerWallet,
        collateralCurrencyToIBC,
      );

      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      const amountToClose = await collateralWorth(
        oracleInstance,
        collateralCurrency,
        minAsset * partialCloseInMinAssets,
      );
      const { min: minPrice, max: maxPrice } = await collateralPriceBand();
      const closedAmountToLPN_max = Math.trunc(
        +amountToClose.amount / minPrice,
      );
      const closedAmountToLPN_min = Math.trunc(
        +amountToClose.amount / maxPrice,
      );

      await leaseInstance.closePositionLease(
        borrowerWallet,
        customFees.exec,
        amountToClose,
      );
      expect(await waitLeaseInProgressToBeNull(leaseInstance)).toBe(undefined);

      const loanStateAfter = await openedLoan(leaseInstance);
      const obligationsAfter = getLeaseObligations(loanStateAfter, true);

      expect(BigInt(loanStateAfter.amount.amount)).toBe(
        BigInt(loanStateBefore.amount.amount) - BigInt(amountToClose.amount),
      );
      expect(BigInt(loanStateAfter.principal_due.amount)).toBeLessThan(
        BigInt(loanStateBefore.principal_due.amount),
      );
      expect(BigInt(obligationsAfter)).toBeGreaterThanOrEqual(
        BigInt(obligationsBefore) - BigInt(closedAmountToLPN_max),
      );
      expect(BigInt(obligationsAfter)).toBeLessThanOrEqual(
        BigInt(obligationsBefore) - BigInt(closedAmountToLPN_min),
      );

      expect(await balanceOf(borrowerWallet, lppCurrencyToIBC)).toBe(
        borrowerBalanceBefore_LPN,
      );
      expect(await balanceOf(borrowerWallet, collateralCurrencyToIBC)).toBe(
        borrowerBalanceBefore_C,
      );
    });

    test('the borrower closes the loan in full - the loan closes and the change reaches the borrower in the lpn', async () => {
      const leasesBefore = await leaserInstance.getCurrentOpenLeasesByOwner(
        borrowerWallet.address as string,
      );
      const loanStateBefore = await openedLoan(leaseInstance);
      const obligations = getLeaseObligations(loanStateBefore, true);
      const borrowerBalanceBefore_LPN = await balanceOf(
        borrowerWallet,
        lppCurrencyToIBC,
      );

      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      const { min: minPrice, max: maxPrice } = await collateralPriceBand();
      const loanAmountToLPN_max = +loanStateBefore.amount.amount / minPrice;
      const loanAmountToLPN_min = +loanStateBefore.amount.amount / maxPrice;

      await leaseInstance.closePositionLease(borrowerWallet, customFees.exec);
      expect(await waitLeaseInProgressToBeNull(leaseInstance)).toBe(undefined);

      expect((await leaseInstance.getLeaseStatus()).closed).toBeDefined();

      const borrowerBalanceAfter_LPN = await balanceOf(
        borrowerWallet,
        lppCurrencyToIBC,
      );

      expect(borrowerBalanceAfter_LPN).toBeLessThanOrEqual(
        borrowerBalanceBefore_LPN +
          BigInt(Math.trunc(loanAmountToLPN_max - obligations)),
      );
      expect(borrowerBalanceAfter_LPN).toBeGreaterThanOrEqual(
        borrowerBalanceBefore_LPN +
          BigInt(Math.trunc(loanAmountToLPN_min - obligations)),
      );

      const leasesAfter = await leaserInstance.getCurrentOpenLeasesByOwner(
        borrowerWallet.address as string,
      );
      expect(leasesAfter.length).toBe(leasesBefore.length - 1);
      expect(leasesAfter).not.toContain(leaseAddress);

      await returnAmountToTheMainAccount(borrowerWallet, lppCurrencyToIBC);
    });
  },
);
