import { CosmWasmClient, ExecuteResult } from '@cosmjs/cosmwasm';
import { Coin as StargateCoin } from '@cosmjs/proto-signing';
import { StdFee } from '@cosmjs/stargate';
import { NolusWallet } from '../../nolus';

import {
  configLeasesMsg,
  configLoansMsg,
  currentOpenLeasesByOwnerMsg,
  leaseQuoteMsg,
  leaserConfigMsg,
  openLeaseMsg,
  openLoanMsg,
  quoteLoanMsg,
} from '../messages';
import type {
  Coin,
  LeaseApply,
  LeaseConfig,
  LeaserConfig,
  LoanConfig,
  LoanQuote,
  Permille,
} from '../types';

export class Leaser {
  constructor(
    private cosmWasmClient: CosmWasmClient,
    private contractAddress: string,
  ) {}

  async getLeaserConfig(): Promise<LeaserConfig> {
    return this.cosmWasmClient.queryContractSmart(
      this.contractAddress,
      leaserConfigMsg(),
    );
  }

  async getCurrentOpenLeasesByOwner(ownerAddress: string): Promise<string[]> {
    return this.cosmWasmClient.queryContractSmart(
      this.contractAddress,
      currentOpenLeasesByOwnerMsg(ownerAddress),
    );
  }

  async leaseQuote(
    downpaymentAmount: string,
    downpaymentCurrency: string,
    leaseAsset: string,
    maxLtd?: Permille,
  ): Promise<LeaseApply> {
    return this.cosmWasmClient.queryContractSmart(
      this.contractAddress,
      leaseQuoteMsg(downpaymentAmount, downpaymentCurrency, leaseAsset, maxLtd),
    );
  }

  async quoteLoan(collateral: Coin, maxLtv?: Permille): Promise<LoanQuote> {
    return this.cosmWasmClient.queryContractSmart(
      this.contractAddress,
      quoteLoanMsg(collateral, maxLtv),
    );
  }

  async openLease(
    nolusWallet: NolusWallet,
    leaseCurrency: string,
    fee: StdFee | 'auto' | number,
    maxLtd?: Permille,
    fundCoin?: StargateCoin[],
  ): Promise<ExecuteResult> {
    return nolusWallet.executeContract(
      this.contractAddress,
      openLeaseMsg(leaseCurrency, maxLtd),
      fee,
      undefined,
      fundCoin,
    );
  }

  async openLoan(
    nolusWallet: NolusWallet,
    fundCoin: StargateCoin[],
    fee: StdFee | 'auto' | number,
    maxLtv?: Permille,
  ): Promise<ExecuteResult> {
    return nolusWallet.executeContract(
      this.contractAddress,
      openLoanMsg(maxLtv),
      fee,
      undefined,
      fundCoin,
    );
  }

  async configLeases(
    nolusWallet: NolusWallet,
    config: LeaseConfig,
    fee: StdFee | 'auto' | number,
  ): Promise<ExecuteResult> {
    return nolusWallet.executeContract(
      this.contractAddress,
      configLeasesMsg(config),
      fee,
    );
  }

  async configLoans(
    nolusWallet: NolusWallet,
    config: LoanConfig,
    fee: StdFee | 'auto' | number,
  ): Promise<ExecuteResult> {
    return nolusWallet.executeContract(
      this.contractAddress,
      configLoansMsg(config),
      fee,
    );
  }
}
