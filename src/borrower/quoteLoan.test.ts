import { NolusClient } from '../util/nolus';
import { runOrSkip } from '../util/testingRules';
import NODE_ENDPOINT from '../util/clients';
import {
  calcQuoteAnnualInterestRate,
  currencyPriceObjToNumbers,
} from '../util/smart-contracts/calculations';
import { provideEnoughLoanLiquidity } from '../util/smart-contracts/actions/lender';
import {
  collateralWorth,
  getLoanCollateralCurrency,
  getLoanConfig,
  LOAN_COLLATERAL_IN_MIN_ASSETS,
} from '../util/smart-contracts/actions/borrower';
import { Leaser, Lpp, Oracle } from '../util/contracts';
import type {
  Coin,
  InterestRate,
  LoanConfig,
  LoanQuote,
  Permille,
} from '../util/contracts';

runOrSkip(process.env.TEST_BORROWER as string)(
  'Borrower tests - Quote loan',
  () => {
    let lppCurrency: string;
    let collateralCurrency: string;
    let collateral: Coin;
    let leaserInstance: Leaser;
    let oracleInstance: Oracle;
    let lppInstance: Lpp;
    let borrowRate: InterestRate;
    let loanConfig: LoanConfig;
    let initialLtv: Permille;
    let minAsset: number;
    let minTransaction: number;

    const leaserContractAddress = process.env.LEASER_ADDRESS as string;
    const lppContractAddress = process.env.LPP_ADDRESS as string;
    const oracleContractAddress = process.env.ORACLE_ADDRESS as string;

    function borrowAt(collateralValue: Coin, ltv: Permille): bigint {
      return (BigInt(collateralValue.amount) * BigInt(ltv)) / 1000n;
    }

    async function testQuoteWithInvalidParams(
      collateral: Coin,
      message: string,
      maxLtv?: Permille,
    ) {
      const quoteQueryResult = () =>
        leaserInstance.quoteLoan(collateral, maxLtv);

      await expect(quoteQueryResult).rejects.toThrow(message);
    }

    async function quoteWithinOracleBand(
      maxLtv?: Permille,
    ): Promise<LoanQuote> {
      const { min: minToleranceCurrencyPrice, max: maxToleranceCurrencyPrice } =
        currencyPriceObjToNumbers(
          await oracleInstance.getBasePrice(collateralCurrency),
          1,
        );

      const quote = await leaserInstance.quoteLoan(collateral, maxLtv);

      expect(quote.collateral_value.ticker).toBe(lppCurrency);
      expect(+quote.collateral_value.amount).toBeGreaterThanOrEqual(
        Math.trunc(+collateral.amount / maxToleranceCurrencyPrice),
      );
      expect(+quote.collateral_value.amount).toBeLessThanOrEqual(
        Math.trunc(+collateral.amount / minToleranceCurrencyPrice),
      );
      expect(quote.borrow.ticker).toBe(lppCurrency);
      expect(quote.annual_interest_rate_margin).toBe(
        loanConfig.interest_rate_margin,
      );

      return quote;
    }

    beforeAll(async () => {
      NolusClient.setInstance(NODE_ENDPOINT);
      const cosm = await NolusClient.getInstance().getCosmWasmClient();

      leaserInstance = new Leaser(cosm, leaserContractAddress);
      lppInstance = new Lpp(cosm, lppContractAddress);
      oracleInstance = new Oracle(cosm, oracleContractAddress);

      lppCurrency = process.env.LPP_BASE_CURRENCY as string;
      collateralCurrency = await getLoanCollateralCurrency(oracleInstance);

      borrowRate = (await lppInstance.getLppConfig()).borrow_rate;

      loanConfig = await getLoanConfig(leaserInstance);
      initialLtv = loanConfig.position_spec.liability.initial;
      minAsset = +loanConfig.position_spec.min_asset.amount;
      minTransaction = +loanConfig.position_spec.min_transaction.amount;

      collateral = await collateralWorth(
        oracleInstance,
        collateralCurrency,
        minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS,
      );

      await provideEnoughLoanLiquidity(leaserInstance, lppInstance, collateral);
    });

    test('the borrower should be able to get a loan quote depending on the collateral', async () => {
      const quote = await quoteWithinOracleBand();

      expect(BigInt(quote.borrow.amount)).toBe(
        borrowAt(quote.collateral_value, initialLtv),
      );

      const lppInformation = await lppInstance.getLppBalance();

      expect(
        calcQuoteAnnualInterestRate(
          BigInt(lppInformation.total_principal_due.amount),
          BigInt(lppInformation.total_interest_due.amount),
          BigInt(quote.borrow.amount),
          BigInt(lppInformation.balance.amount),
          borrowRate,
        ),
      ).toBe(quote.annual_interest_rate);
    });

    test('the borrower should be able to get a loan quote with max ltv below the initial liability', async () => {
      const maxLtv = initialLtv - 100;

      const quote = await quoteWithinOracleBand(maxLtv);

      expect(BigInt(quote.borrow.amount)).toBe(
        borrowAt(quote.collateral_value, maxLtv),
      );
    });

    test('a max ltv above the initial liability is capped at the initial liability', async () => {
      const maxLtv = Math.min(initialLtv + 100, 1000);

      const quote = await quoteWithinOracleBand(maxLtv);

      expect(BigInt(quote.borrow.amount)).toBe(
        borrowAt(quote.collateral_value, initialLtv),
      );
    });

    test('the borrower tries to get a loan quote with max ltv = 0 - should produce an error', async () => {
      await testQuoteWithInvalidParams(
        collateral,
        `The loan quote is refused, cause: [Lease] The borrow should worth at least ${minTransaction} ${lppCurrency}`,
        0,
      );
    });

    test('the borrower tries to get a loan quote whose borrow is less than the "min_transaction" - should produce an error', async () => {
      const maxLtv = Math.floor(
        (minTransaction * 1000) /
          (2 * minAsset * LOAN_COLLATERAL_IN_MIN_ASSETS),
      );

      expect(maxLtv).toBeGreaterThan(0);

      await testQuoteWithInvalidParams(
        collateral,
        `The loan quote is refused, cause: [Lease] The borrow should worth at least ${minTransaction} ${lppCurrency}`,
        maxLtv,
      );
    });

    test('the borrower tries to get a loan quote for collateral worth less than the "min_asset" - should produce an error', async () => {
      const smallCollateral = await collateralWorth(
        oracleInstance,
        collateralCurrency,
        (minAsset + minTransaction) / 2,
      );

      await testQuoteWithInvalidParams(
        smallCollateral,
        `The loan quote is refused, cause: [Lease] The collateral should worth at least ${minAsset} ${lppCurrency}`,
        1000,
      );
    });

    test('the borrower tries to get a loan quote with the lpn as collateral - should produce an error', async () => {
      await testQuoteWithInvalidParams(
        { amount: minAsset.toString(), ticker: lppCurrency },
        `Found a symbol '${lppCurrency}' pretending to be ticker of a currency pertaining to the lease group`,
      );
    });

    test('the borrower tries to get a loan quote with max ltv > 100% - should produce an error', async () => {
      await testQuoteWithInvalidParams(
        collateral,
        'Upper bound has been crossed! Upper bound is: 1000, but got: 1001‰!',
        1001,
      );
    });

    test('the borrower tries to get a loan quote for more than the liquidity in lpp - should be rejected with an information message', async () => {
      const lppLiquidity = +(await lppInstance.getLppBalance()).balance.amount;

      const unavailableCollateral = await collateralWorth(
        oracleInstance,
        collateralCurrency,
        Math.ceil((2 * lppLiquidity * 1000) / initialLtv),
      );

      await testQuoteWithInvalidParams(unavailableCollateral, 'No Liquidity');
    });
  },
);
