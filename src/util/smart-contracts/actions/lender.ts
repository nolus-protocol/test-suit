import { getUser1Wallet } from '../../clients';
import { customFees } from '../../utils';
import { currencyTicker_To_IBC } from '../calculations';
import type { Coin, Leaser, Lpp } from '../../contracts';

const DEPOSIT_AMOUNT_LPP = '100000';

const NO_LIQUIDITY = 'No Liquidity';
const MAX_DEPOSITS = 20;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function depositUntilQuoted(
  lppInstance: Lpp,
  quote: () => Promise<unknown>,
  request: string,
): Promise<void> {
  const userWithBalanceWallet = await getUser1Wallet();
  const lppCurrencyToIBC = await currencyTicker_To_IBC(
    process.env.LPP_BASE_CURRENCY as string,
  );

  for (let deposits = 0; deposits <= MAX_DEPOSITS; deposits++) {
    try {
      await quote();

      return;
    } catch (error) {
      const reason = reasonOf(error);

      if (!reason.includes(NO_LIQUIDITY)) {
        throw error;
      }

      if (deposits === MAX_DEPOSITS) {
        throw new Error(
          `The LPP still cannot quote ${request} after ${MAX_DEPOSITS} deposits of ` +
            `${DEPOSIT_AMOUNT_LPP}. Top the LPP up by hand, or lower the amount — this stops ` +
            `here rather than depositing the account dry.`,
        );
      }

      const held = BigInt(
        (
          await userWithBalanceWallet.getBalance(
            userWithBalanceWallet.address as string,
            lppCurrencyToIBC,
          )
        ).amount,
      );

      if (held < BigInt(DEPOSIT_AMOUNT_LPP)) {
        throw new Error(
          `The LPP cannot quote ${request} for want of liquidity, and the main account holds ` +
            `${held} of ${lppCurrencyToIBC} — less than the ${DEPOSIT_AMOUNT_LPP} one deposit ` +
            `costs. Fund the account or top the LPP up by hand.`,
        );
      }

      await lppInstance.deposit(userWithBalanceWallet, customFees.exec, [
        { denom: lppCurrencyToIBC, amount: DEPOSIT_AMOUNT_LPP },
      ]);
    }
  }
}

export async function provideEnoughLiquidity(
  leaserInstance: Leaser,
  lppInstance: Lpp,
  downpayment: string,
  downpaymentCurrency: string,
  leaseCurrency: string,
) {
  await depositUntilQuoted(
    lppInstance,
    () =>
      leaserInstance.leaseQuote(
        downpayment,
        downpaymentCurrency,
        leaseCurrency,
      ),
    `a ${downpayment} ${downpaymentCurrency} downpayment into ${leaseCurrency}`,
  );
}

export async function provideEnoughLoanLiquidity(
  leaserInstance: Leaser,
  lppInstance: Lpp,
  collateral: Coin,
) {
  await depositUntilQuoted(
    lppInstance,
    () => leaserInstance.quoteLoan(collateral),
    `a loan against ${collateral.amount} ${collateral.ticker}`,
  );
}
