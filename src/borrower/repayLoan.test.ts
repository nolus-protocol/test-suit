import type { Coin } from '@cosmjs/amino';
import type { CosmWasmClient } from '@cosmjs/cosmwasm';
import { NolusClient } from '../util/nolus';
import type { NolusWallet } from '../util/nolus';
import { customFees } from '../util/utils';
import NODE_ENDPOINT, {
  createWallet,
  getUser1Wallet,
  txSearchByEvents,
} from '../util/clients';
import { sendInitExecuteFeeTokens } from '../util/transfer';
import { currencyTicker_To_IBC } from '../util/smart-contracts/calculations';
import { runOrSkip } from '../util/testingRules';
import {
  balanceOf,
  getChangeFromRepayTx,
  getLeaseObligations,
  getPrincipalPaidFromRepayTx,
  getTotalPaidFromRepayTx,
  openedLoan,
} from '../util/smart-contracts/getters';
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
import { Lease, Leaser, Lpp, Oracle } from '../util/contracts';
import type { LeaseStatus } from '../util/contracts';

runOrSkip(process.env.TEST_BORROWER as string)(
  'Borrower tests - Repay loan',
  () => {
    let userWithBalanceWallet: NolusWallet;
    let borrowerWallet: NolusWallet;
    let lppCurrency: string;
    let lppCurrencyToIBC: string;
    let collateralCurrency: string;
    let collateralCurrencyToIBC: string;
    let cosm: CosmWasmClient;
    let leaserInstance: Leaser;
    let leaseInstance: Lease;
    let leaseAddress: string;
    let paymentsCount = 0;

    const leaserContractAddress = process.env.LEASER_ADDRESS as string;
    const lppContractAddress = process.env.LPP_ADDRESS as string;
    const oracleContractAddress = process.env.ORACLE_ADDRESS as string;

    // Covers the interest that accrues between reading the obligations and the repay landing.
    const excess = 1000n;

    // A refused repay leaves the state whole, bar what an open loan moves with time: due_margin,
    // due_interest, overdue_margin, overdue_interest, overdue_collect_in, validity and
    // due_projection_ns.
    function unchangedPart({ opened, ...rest }: LeaseStatus) {
      if (opened === undefined) {
        return rest;
      }

      const {
        amount,
        loan_interest_rate,
        margin_interest_rate,
        principal_due,
        close_policy,
        status,
      } = opened;

      return {
        ...rest,
        opened: {
          amount,
          loan_interest_rate,
          margin_interest_rate,
          principal_due,
          close_policy,
          status,
        },
      };
    }

    async function fundBorrower(payment: Coin) {
      await userWithBalanceWallet.transferAmount(
        borrowerWallet.address as string,
        [payment],
        customFees.transfer,
      );
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );
    }

    async function lastRepayTx() {
      return (
        await txSearchByEvents(
          `wasm-ls-repay._contract_address='${leaseAddress}'`,
          paymentsCount,
          1,
        )
      ).txs[0];
    }

    async function testRepaymentWithInvalidParams(
      payment: Coin,
      message: string,
    ) {
      if (+payment.amount > 0) {
        await userWithBalanceWallet.transferAmount(
          borrowerWallet.address as string,
          [payment],
          customFees.transfer,
        );
      }
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      const leaseStateBefore = unchangedPart(
        await leaseInstance.getLeaseStatus(),
      );

      const result = () =>
        leaseInstance.repayLease(borrowerWallet, customFees.exec, [payment]);

      await expect(result).rejects.toThrow(message);

      expect(unchangedPart(await leaseInstance.getLeaseStatus())).toEqual(
        leaseStateBefore,
      );

      await returnAmountToTheMainAccount(borrowerWallet, payment.denom);
    }

    beforeAll(async () => {
      NolusClient.setInstance(NODE_ENDPOINT);
      cosm = await NolusClient.getInstance().getCosmWasmClient();

      userWithBalanceWallet = await getUser1Wallet();
      borrowerWallet = await createWallet();

      leaserInstance = new Leaser(cosm, leaserContractAddress);
      const lppInstance = new Lpp(cosm, lppContractAddress);
      const oracleInstance = new Oracle(cosm, oracleContractAddress);

      lppCurrency = process.env.LPP_BASE_CURRENCY as string;
      lppCurrencyToIBC = await currencyTicker_To_IBC(lppCurrency);
      collateralCurrency = await getLoanCollateralCurrency(oracleInstance);
      collateralCurrencyToIBC = await currencyTicker_To_IBC(collateralCurrency);

      expect(lppCurrencyToIBC).not.toBe('');
      expect(collateralCurrencyToIBC).not.toBe('');

      const minAsset = +(await getLoanConfig(leaserInstance)).position_spec
        .min_asset.amount;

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

      console.log('REPAY LOAN tests --- Loan address: ', leaseAddress);
      expect(await waitLeaseOpeningProcess(leaseInstance)).toBe(undefined);
    });

    afterAll(async () => {
      await closeOwnedPositions(leaserInstance, borrowerWallet);
    });

    test('the borrower repays part of a loan in the lpn - the principal falls by the repaid principal and the collateral stays', async () => {
      const leaseStateBeforeRepay = await openedLoan(leaseInstance);

      const payment = {
        denom: lppCurrencyToIBC,
        amount: (
          BigInt(leaseStateBeforeRepay.principal_due.amount) / 3n
        ).toString(),
      };

      await fundBorrower(payment);
      const borrowerBalanceBefore_LPN = await balanceOf(
        borrowerWallet,
        lppCurrencyToIBC,
      );

      await leaseInstance.repayLease(borrowerWallet, customFees.exec, [
        payment,
      ]);
      paymentsCount++;

      // A loan settles an LPN repayment within the transaction — there is nothing to swap.
      const leaseStateAfterRepay = await openedLoan(leaseInstance);
      expect(leaseStateAfterRepay.status).toBe('idle');

      const repayTxResponse = await lastRepayTx();
      expect(getTotalPaidFromRepayTx(repayTxResponse)).toBe(
        BigInt(payment.amount),
      );
      const principalPaid = getPrincipalPaidFromRepayTx(repayTxResponse);

      expect(BigInt(leaseStateAfterRepay.principal_due.amount)).toBe(
        BigInt(leaseStateBeforeRepay.principal_due.amount) - principalPaid,
      );
      expect(leaseStateAfterRepay.amount).toEqual(leaseStateBeforeRepay.amount);

      expect(await balanceOf(borrowerWallet, lppCurrencyToIBC)).toBe(
        borrowerBalanceBefore_LPN - BigInt(payment.amount),
      );
    });

    test('the borrower tries to repay a loan in its collateral currency - should produce an error', async () => {
      await testRepaymentWithInvalidParams(
        { denom: collateralCurrencyToIBC, amount: '1000' }, // any amount
        `Repayment in '${collateralCurrency}' is not supported; repay in the LPN`,
      );
    });

    test('the borrower tries to repay a loan with 0 amount - should produce an error', async () => {
      await testRepaymentWithInvalidParams(
        { denom: lppCurrencyToIBC, amount: '0' },
        'amount is not positive',
      );
    });

    test('the borrower repays the loan at once with excess - the collateral comes back unswapped', async () => {
      const leaseStateBeforeRepay = await openedLoan(leaseInstance);

      const payment = {
        denom: lppCurrencyToIBC,
        amount: (
          BigInt(getLeaseObligations(leaseStateBeforeRepay, true)) + excess
        ).toString(),
      };

      await fundBorrower(payment);
      const borrowerBalanceBefore_LPN = await balanceOf(
        borrowerWallet,
        lppCurrencyToIBC,
      );
      const borrowerBalanceBefore_C = await balanceOf(
        borrowerWallet,
        collateralCurrencyToIBC,
      );

      await leaseInstance.repayLease(borrowerWallet, customFees.exec, [
        payment,
      ]);
      paymentsCount++;

      expect(await waitLeaseInProgressToBeNull(leaseInstance)).toBe(undefined);
      expect((await leaseInstance.getLeaseStatus()).closed).toBeDefined();

      const change = getChangeFromRepayTx(await lastRepayTx());

      expect(await balanceOf(borrowerWallet, collateralCurrencyToIBC)).toBe(
        borrowerBalanceBefore_C + BigInt(leaseStateBeforeRepay.amount.amount),
      );
      expect(await balanceOf(borrowerWallet, lppCurrencyToIBC)).toBe(
        borrowerBalanceBefore_LPN - BigInt(payment.amount) + change,
      );

      expect(
        await leaserInstance.getCurrentOpenLeasesByOwner(
          borrowerWallet.address as string,
        ),
      ).not.toContain(leaseAddress);

      await returnAmountToTheMainAccount(
        borrowerWallet,
        collateralCurrencyToIBC,
      );
    });

    test('the borrower tries to repay an already closed loan - should produce an error', async () => {
      expect(await leaseInstance.getLeaseStatus()).toEqual({ closed: [] });

      await testRepaymentWithInvalidParams(
        { denom: lppCurrencyToIBC, amount: '11' }, // any amount
        `The operation 'repay' is not supported in the current state`,
      );

      expect(await leaseInstance.getLeaseStatus()).toEqual({ closed: [] });
    });
  },
);
