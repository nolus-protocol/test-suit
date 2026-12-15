import type { CosmWasmClient } from '@cosmjs/cosmwasm';
import type { Coin as StargateCoin } from '@cosmjs/proto-signing';
import { NolusClient } from '../util/nolus';
import type { NolusWallet } from '../util/nolus';
import NODE_ENDPOINT, {
  createWallet,
  getUser1Wallet,
  txSearchByEvents,
} from '../util/clients';
import {
  BLOCK_CREATION_TIME_DEV_SEC,
  customFees,
  LEASE_SETTLEMENT_TIMEOUT_SEC,
  NATIVE_MINIMAL_DENOM,
  NATIVE_TICKER,
  sleep,
} from '../util/utils';
import { sendInitExecuteFeeTokens } from '../util/transfer';
import { currencyTicker_To_IBC } from '../util/smart-contracts/calculations';
import { runOrSkip } from '../util/testingRules';
import {
  balanceOf,
  getLeaseAddressFromOpenLeaseResponse,
  openedLoan,
} from '../util/smart-contracts/getters';
import {
  closeLease,
  closeOwnedPositions,
  collateralWorth,
  getLoanCollateralCurrency,
  getLoanConfig,
  LOAN_COLLATERAL_IN_MIN_ASSETS,
  returnAmountToTheMainAccount,
  waitLeaseOpeningProcess,
} from '../util/smart-contracts/actions/borrower';
import { provideEnoughLoanLiquidity } from '../util/smart-contracts/actions/lender';
import { Lease, Leaser, Lpp, Oracle } from '../util/contracts';
import type { LoanConfig, Permille } from '../util/contracts';

runOrSkip(process.env.TEST_BORROWER as string)(
  'Borrower tests - Open a loan',
  () => {
    let userWithBalanceWallet: NolusWallet;
    let borrowerWallet: NolusWallet;
    let lppCurrency: string;
    let lppCurrencyToIBC: string;
    let collateralCurrency: string;
    let collateralCurrencyToIBC: string;
    let lppInstance: Lpp;
    let leaserInstance: Leaser;
    let oracleInstance: Oracle;
    let cosm: CosmWasmClient;
    let loanConfig: LoanConfig;
    let minAsset: number;
    let minTransaction: number;

    const leaserContractAddress = process.env.LEASER_ADDRESS as string;
    const lppContractAddress = process.env.LPP_ADDRESS as string;
    const oracleContractAddress = process.env.ORACLE_ADDRESS as string;

    // The quote and the open read the oracle a few blocks apart.
    const quoteTolerancePercent = 1;

    // The loan can reach `opened` before its first state query, so the request it was opened with
    // is read from its open event rather than from the `opening_loan` state.
    async function loanOpenEvent(
      leaseAddress: string,
    ): Promise<(key: string) => string> {
      const deadline = Date.now() + LEASE_SETTLEMENT_TIMEOUT_SEC * 1000;

      do {
        const { txs } = await txSearchByEvents(
          `wasm-ls-loan-open.id='${leaseAddress}'`,
          1,
          1,
        );
        const event = txs[0]?.result.events.find(
          ({ type }) => type === 'wasm-ls-loan-open',
        );

        if (event !== undefined) {
          return (key) => {
            const attribute = event.attributes.find((a) => a.key === key);

            if (attribute === undefined) {
              throw new Error(
                `The loan-open event of ${leaseAddress} carries no '${key}': ${JSON.stringify(event)}.`,
              );
            }

            return attribute.value;
          };
        }

        console.log('Waiting for the loan-open event of ', leaseAddress);
        await sleep(BLOCK_CREATION_TIME_DEV_SEC);
      } while (Date.now() < deadline);

      throw new Error(
        `No loan-open event for ${leaseAddress} after ${LEASE_SETTLEMENT_TIMEOUT_SEC}s.`,
      );
    }

    async function testOpening(maxLtv?: Permille) {
      const collateral = await collateralWorth(
        oracleInstance,
        collateralCurrency,
        minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS,
      );
      const collateralCoin = {
        denom: collateralCurrencyToIBC,
        amount: collateral.amount,
      };

      await provideEnoughLoanLiquidity(leaserInstance, lppInstance, collateral);

      await userWithBalanceWallet.transferAmount(
        borrowerWallet.address as string,
        [collateralCoin],
        customFees.transfer,
      );
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      const [borrowerBalanceBefore_C, borrowerBalanceBefore_LPN, leasesBefore] =
        await Promise.all([
          balanceOf(borrowerWallet, collateralCurrencyToIBC),
          balanceOf(borrowerWallet, lppCurrencyToIBC),
          leaserInstance.getCurrentOpenLeasesByOwner(
            borrowerWallet.address as string,
          ),
        ]);

      const quote = await leaserInstance.quoteLoan(collateral, maxLtv);

      const response = await leaserInstance.openLoan(
        borrowerWallet,
        [collateralCoin],
        customFees.exec,
        maxLtv,
      );

      const leaseAddress = getLeaseAddressFromOpenLeaseResponse(response);
      console.log('Loan address: ', leaseAddress);
      const leaseInstance = new Lease(cosm, leaseAddress);

      const leasesAfter = await leaserInstance.getCurrentOpenLeasesByOwner(
        borrowerWallet.address as string,
      );
      expect(leasesAfter.length).toBe(leasesBefore.length + 1);
      expect(leasesAfter).toContain(leaseAddress);

      expect(await leaseInstance.getKind()).toBe('loan');

      expect(await balanceOf(borrowerWallet, collateralCurrencyToIBC)).toBe(
        borrowerBalanceBefore_C - BigInt(collateral.amount),
      );

      expect(await waitLeaseOpeningProcess(leaseInstance)).toBe(undefined);

      const loanOpen = await loanOpenEvent(leaseAddress);
      const principal = loanOpen('loan-amount');

      expect(loanOpen('customer')).toBe(borrowerWallet.address);
      expect(loanOpen('collateral-amount')).toBe(collateral.amount);
      expect(loanOpen('collateral-symbol')).toBe(collateral.ticker);
      expect(loanOpen('loan-symbol')).toBe(lppCurrency);
      expect(+principal).toBeGreaterThanOrEqual(
        Math.trunc(+quote.borrow.amount * (1 - quoteTolerancePercent / 100)),
      );
      expect(+principal).toBeLessThanOrEqual(
        Math.ceil(+quote.borrow.amount * (1 + quoteTolerancePercent / 100)),
      );

      const opened = await openedLoan(leaseInstance);

      expect(opened.amount).toEqual(collateral);
      expect(opened.principal_due).toEqual({
        amount: principal,
        ticker: lppCurrency,
      });
      expect(opened.margin_interest_rate).toBe(loanConfig.interest_rate_margin);
      expect(opened.status).toBe('idle');
      expect(opened.close_policy).toEqual({
        take_profit: null,
        stop_loss: null,
      });

      const [borrowerBalanceAfter_LPN, borrowerBalanceAfter_C] =
        await Promise.all([
          balanceOf(borrowerWallet, lppCurrencyToIBC),
          balanceOf(borrowerWallet, collateralCurrencyToIBC),
        ]);
      expect(borrowerBalanceAfter_LPN).toBe(
        borrowerBalanceBefore_LPN + BigInt(principal),
      );
      expect(borrowerBalanceAfter_C).toBe(
        borrowerBalanceBefore_C - BigInt(collateral.amount),
      );

      await closeLease(leaseInstance, borrowerWallet, lppCurrency);
    }

    async function testOpeningWithInvalidParams(
      funds: StargateCoin[],
      message: string,
      maxLtv?: Permille,
    ) {
      if (funds.length > 0) {
        await userWithBalanceWallet.transferAmount(
          borrowerWallet.address as string,
          funds,
          customFees.transfer,
        );
      }
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      const [balancesBefore, leasesBefore] = await Promise.all([
        Promise.all(funds.map(({ denom }) => balanceOf(borrowerWallet, denom))),
        leaserInstance.getCurrentOpenLeasesByOwner(
          borrowerWallet.address as string,
        ),
      ]);

      const openLoan = () =>
        leaserInstance.openLoan(borrowerWallet, funds, customFees.exec, maxLtv);

      await expect(openLoan).rejects.toThrow(message);

      const fee = BigInt(customFees.exec.amount[0].amount);
      const balancesAfter = await Promise.all(
        funds.map(({ denom }) => balanceOf(borrowerWallet, denom)),
      );
      for (const [index, { denom }] of funds.entries()) {
        expect(balancesAfter[index]).toBe(
          balancesBefore[index] - (denom === NATIVE_MINIMAL_DENOM ? fee : 0n),
        );
      }

      expect(
        await leaserInstance.getCurrentOpenLeasesByOwner(
          borrowerWallet.address as string,
        ),
      ).toEqual(leasesBefore);

      // One at a time: each return is a send from the same wallet and takes its next sequence.
      for (const { denom } of funds) {
        if (denom !== NATIVE_MINIMAL_DENOM) {
          await returnAmountToTheMainAccount(borrowerWallet, denom);
        }
      }
    }

    async function collateralCoinWorth(
      lpnValue: number,
    ): Promise<StargateCoin> {
      return {
        denom: collateralCurrencyToIBC,
        amount: (
          await collateralWorth(oracleInstance, collateralCurrency, lpnValue)
        ).amount,
      };
    }

    beforeAll(async () => {
      NolusClient.setInstance(NODE_ENDPOINT);
      cosm = await NolusClient.getInstance().getCosmWasmClient();

      userWithBalanceWallet = await getUser1Wallet();
      borrowerWallet = await createWallet();

      leaserInstance = new Leaser(cosm, leaserContractAddress);
      oracleInstance = new Oracle(cosm, oracleContractAddress);
      lppInstance = new Lpp(cosm, lppContractAddress);

      loanConfig = await getLoanConfig(leaserInstance);
      minAsset = +loanConfig.position_spec.min_asset.amount;
      minTransaction = +loanConfig.position_spec.min_transaction.amount;

      lppCurrency = process.env.LPP_BASE_CURRENCY as string;
      lppCurrencyToIBC = await currencyTicker_To_IBC(lppCurrency);
      collateralCurrency = await getLoanCollateralCurrency(oracleInstance);
      collateralCurrencyToIBC = await currencyTicker_To_IBC(collateralCurrency);

      expect(lppCurrencyToIBC).not.toBe('');
      expect(collateralCurrencyToIBC).not.toBe('');
    });

    afterAll(async () => {
      await closeOwnedPositions(leaserInstance, borrowerWallet);
    });

    test('the borrower opens a loan - it is paid the principal in the lpn and the loan holds the collateral', async () => {
      await testOpening();
    });

    test('the borrower should be able to open a loan with max ltv below the initial liability', async () => {
      const maxLtv = loanConfig.position_spec.liability.initial - 100;

      await testOpening(maxLtv);
    });

    test('the borrower tries to open a loan without collateral - should produce an error', async () => {
      await testOpeningWithInvalidParams(
        [],
        'Invalid collateral! Cause: no coin attached',
      );
    });

    test('the borrower tries to open a loan with more than one coin attached - should produce an error', async () => {
      const funds = [
        await collateralCoinWorth(minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS),
        { denom: lppCurrencyToIBC, amount: minAsset.toString() },
      ].sort((a, b) => (a.denom < b.denom ? -1 : a.denom > b.denom ? 1 : 0));

      await testOpeningWithInvalidParams(
        funds,
        'Invalid collateral! Cause: more than one coin attached',
      );
    });

    test('the borrower tries to open a loan with the lpn as collateral - should produce an error', async () => {
      await testOpeningWithInvalidParams(
        [{ denom: lppCurrencyToIBC, amount: minAsset.toString() }],
        'Invalid collateral! Cause: the coin is not in a lease currency',
      );
    });

    // The lease converts the coin to the LPN before it checks the currency's group, and the oracle
    // carries no price for the native currency.
    test('the borrower tries to open a loan with the native currency as collateral - should produce an error', async () => {
      await testOpeningWithInvalidParams(
        [{ denom: NATIVE_MINIMAL_DENOM, amount: minAsset.toString() }],
        `Failed to fetch price for the pair ${NATIVE_TICKER}/${lppCurrency}`,
      );
    });

    test('the borrower tries to open a loan whose collateral is worth less than the "min_asset" - should produce an error', async () => {
      await testOpeningWithInvalidParams(
        [await collateralCoinWorth((minAsset + minTransaction) / 2)],
        `The asset amount should worth at least ${minAsset} ${lppCurrency}`,
        1000,
      );
    });

    test('the borrower tries to open a loan whose borrow is less than the "min_transaction" - should produce an error', async () => {
      const collateralValue = minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS;
      const tinyMaxLtv = Math.floor(
        (minTransaction * 1000) / (2 * collateralValue),
      );

      expect(tinyMaxLtv).toBeGreaterThan(0);

      await testOpeningWithInvalidParams(
        [await collateralCoinWorth(collateralValue)],
        `The transaction amount should worth at least ${minTransaction} ${lppCurrency}`,
        tinyMaxLtv,
      );

      await testOpeningWithInvalidParams(
        [await collateralCoinWorth(collateralValue)],
        `The transaction amount should worth at least ${minTransaction} ${lppCurrency}`,
        0,
      );
    });

    test('the borrower tries to open a loan with max ltv > 100% - should produce an error', async () => {
      await testOpeningWithInvalidParams(
        [await collateralCoinWorth(minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS)],
        'Upper bound has been crossed! Upper bound is: 1000, but got: 1001‰!',
        1001,
      );
    });
  },
);
