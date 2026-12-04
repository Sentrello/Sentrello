import "./index.css";
import {
  Assets,
  Banking,
  Bills,
  Budgets,
  Reports,
  TaxAndCurrency,
} from "./accounting";
import { Recurring } from "./recurring";
import { registerScreen } from "./runtime";

/**
 * This bundle's half of Bookkeeping's screens, registered under the nav ids
 * the server offers — the same ids the pages answered to when they were
 * compiled into the host, so every bookmark still opens the page it named.
 */
registerScreen("accounting-bills", Bills);
registerScreen("accounting-banking", Banking);
registerScreen("accounting-budgets", Budgets);
registerScreen("accounting-assets", Assets);
registerScreen("accounting-reports", Reports);
registerScreen("accounting-tax", TaxAndCurrency);
registerScreen("recurring", Recurring);
