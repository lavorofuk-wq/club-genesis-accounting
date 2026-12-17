import type { CashFundingDraftContext } from "./cash-funding";
import type { AccountingWorkspaceData } from "./month-accounting";
import type { StaffRecord, CastRecord } from "./gms";

export type ShopWorkspace = { month: string; store: AccountingWorkspaceData; work: AccountingWorkspaceData };
export type ShopDay = { data: AccountingWorkspaceData; cashContext: CashFundingDraftContext; previousCashChanged?: boolean; duplicate: boolean };
export type ShopTrialMatch = {
  person: CastRecord | StaffRecord;
  previous: { date: string; rate: number };
  introducer?: string;
};
