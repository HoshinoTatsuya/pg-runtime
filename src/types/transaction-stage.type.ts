import type { TRANSACTION_STAGE } from '../constants/transaction-stage.constant';

/** Where the transaction failed: the BEGIN command, the caller's work or COMMIT. */
export type TransactionStage = (typeof TRANSACTION_STAGE)[keyof typeof TRANSACTION_STAGE];
