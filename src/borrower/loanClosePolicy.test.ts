import { NolusClient } from '../util/nolus';
import type { NolusWallet } from '../util/nolus';
import { runOrSkip } from '../util/testingRules';
import NODE_ENDPOINT, { createWallet, getUser1Wallet } from '../util/clients';
import { customFees, PERMILLE_TO_PERCENT } from '../util/utils';
import {
  closeOwnedPositions,
  collateralWorth,
  getLoanCollateralCurrency,
  getLoanConfig,
  LOAN_COLLATERAL_IN_MIN_ASSETS,
  openLoan,
  waitLeaseInProgressToBeNull,
  waitLeaseOpeningProcess,
} from '../util/smart-contracts/actions/borrower';
import { sendInitExecuteFeeTokens } from '../util/transfer';
import { calcLTV } from '../util/smart-contracts/calculations';
import { Lease, Leaser, Lpp, Oracle } from '../util/contracts';
import type { Permille } from '../util/contracts';

interface PolicyChange {
  stopLoss: Permille | null;
  takeProfit: Permille | null;
}

runOrSkip(process.env.TEST_BORROWER as string)(
  'Borrower tests - Loan close policy',
  () => {
    let userWithBalanceWallet: NolusWallet;
    let borrowerWallet: NolusWallet;
    let unauthorizedWallet: NolusWallet;
    let leaserInstance: Leaser;
    let oracleInstance: Oracle;
    let leaseInstance: Lease;
    let maxLTV: number;

    const leaserContractAddress = process.env.LEASER_ADDRESS as string;
    const lppContractAddress = process.env.LPP_ADDRESS as string;
    const oracleContractAddress = process.env.ORACLE_ADDRESS as string;

    async function changeClosePolicyInvalidCases(
      wallet: NolusWallet,
      errorMessage: string | RegExp,
      { stopLoss, takeProfit }: PolicyChange,
    ) {
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        wallet.address as string,
      );

      const broadcastTx = () =>
        leaseInstance.changeClosePolicy(
          wallet,
          customFees.exec,
          stopLoss,
          takeProfit,
        );

      await expect(broadcastTx).rejects.toThrow(errorMessage);
    }

    async function changeClosePolicy({ stopLoss, takeProfit }: PolicyChange) {
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );

      await leaseInstance.changeClosePolicy(
        borrowerWallet,
        customFees.exec,
        stopLoss,
        takeProfit,
      );

      expect(
        (await leaseInstance.getLeaseStatus()).opened?.close_policy,
      ).toEqual({ take_profit: takeProfit, stop_loss: stopLoss });
    }

    beforeAll(async () => {
      NolusClient.setInstance(NODE_ENDPOINT);
      const cosm = await NolusClient.getInstance().getCosmWasmClient();

      leaserInstance = new Leaser(cosm, leaserContractAddress);
      const lppInstance = new Lpp(cosm, lppContractAddress);
      oracleInstance = new Oracle(cosm, oracleContractAddress);

      userWithBalanceWallet = await getUser1Wallet();
      borrowerWallet = await createWallet();
      unauthorizedWallet = await createWallet();

      const loanConfig = await getLoanConfig(leaserInstance);
      maxLTV = loanConfig.position_spec.liability.max;

      const leaseAddress = await openLoan(
        leaserInstance,
        lppInstance,
        await collateralWorth(
          oracleInstance,
          await getLoanCollateralCurrency(oracleInstance),
          +loanConfig.position_spec.min_asset.amount *
            LOAN_COLLATERAL_IN_MIN_ASSETS,
        ),
        borrowerWallet,
      );
      leaseInstance = new Lease(cosm, leaseAddress);

      console.log('Loan address: ', leaseAddress);

      expect(await waitLeaseOpeningProcess(leaseInstance)).toBe(undefined);
      expect(
        (await leaseInstance.getLeaseStatus()).opened?.close_policy,
      ).toEqual({ take_profit: null, stop_loss: null });
    });

    afterAll(async () => {
      await closeOwnedPositions(leaserInstance, borrowerWallet);
    });

    test('an unauthorized account tries to change closePolicy - should produce an error', async () => {
      await changeClosePolicyInvalidCases(
        unauthorizedWallet,
        'Unauthorized access',
        { stopLoss: 1000, takeProfit: 1000 }, // any values
      );
    });

    // The current LTV is the contract's own figure and it moves with the oracle price between the
    // two calls below, so only the strategy — which this case chooses — is pinned.
    test('try to set SL <= currentLTV - should produce an error', async () => {
      const currentLTV = await calcLTV(leaseInstance, oracleInstance);

      for (const stopLoss of [currentLTV, currentLTV - 200]) {
        await changeClosePolicyInvalidCases(
          borrowerWallet,
          new RegExp(
            `Invalid close policy!.*would trigger 'stop loss above or equal to ${stopLoss / PERMILLE_TO_PERCENT}%'!`,
          ),
          { stopLoss, takeProfit: null },
        );
      }
    });

    test('try to set SL >= maxLTV - should produce an error', async () => {
      for (const stopLoss of [maxLTV, maxLTV + 10]) {
        await changeClosePolicyInvalidCases(
          borrowerWallet,
          `The new strategy 'stop loss above or equal to ${stopLoss / PERMILLE_TO_PERCENT}%' is not less than the max lease liability LTV '${maxLTV / PERMILLE_TO_PERCENT}%'!`,
          { stopLoss, takeProfit: null },
        );
      }
    });

    test('try to set TP > currentLTV - should produce an error', async () => {
      const takeProfit = (await calcLTV(leaseInstance, oracleInstance)) + 10;

      await changeClosePolicyInvalidCases(
        borrowerWallet,
        new RegExp(
          `Invalid close policy!.*would trigger 'take profit below ${takeProfit / PERMILLE_TO_PERCENT}%'!`,
        ),
        { stopLoss: null, takeProfit },
      );
    });

    test('try to set TP > max LTV - should produce an error', async () => {
      const takeProfit = maxLTV + 10;

      await changeClosePolicyInvalidCases(
        borrowerWallet,
        `The new strategy 'take profit below ${takeProfit / PERMILLE_TO_PERCENT}%' is not less than the max lease liability LTV '${maxLTV / PERMILLE_TO_PERCENT}%'!`,
        { stopLoss: null, takeProfit },
      );
    });

    test('try to set TP = 0 - should produce an error', async () => {
      await changeClosePolicyInvalidCases(
        borrowerWallet,
        `The close policy 'take profit' should not be zero!`,
        { stopLoss: null, takeProfit: 0 },
      );
    });

    test('the borrower sets a valid SL and TP, then resets both - the loan reports each policy', async () => {
      const currentLTV = await calcLTV(leaseInstance, oracleInstance);

      await changeClosePolicy({
        stopLoss: currentLTV + 10,
        takeProfit: currentLTV - 10,
      });

      await changeClosePolicy({ stopLoss: null, takeProfit: null });
    });

    test('try changing the closePolicy when the loan is closed - should produce an error', async () => {
      await sendInitExecuteFeeTokens(
        userWithBalanceWallet,
        borrowerWallet.address as string,
      );
      await leaseInstance.closePositionLease(borrowerWallet, customFees.exec);

      await waitLeaseInProgressToBeNull(leaseInstance);

      expect((await leaseInstance.getLeaseStatus()).closed).toBeDefined();

      await changeClosePolicyInvalidCases(
        borrowerWallet,
        `The operation 'change close policy' is not supported in the current state`,
        { stopLoss: 111, takeProfit: 111 }, // any values
      );
    });
  },
);
