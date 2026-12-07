import { useQuery } from "@tanstack/react-query";
import { api, charts, listUi, open, ui } from "./runtime";

const {
  Card,
  ErrorNote,
  Loading,
  Page,
  SectionHeading,
  StatFigure,
  formatDate,
  formatMoney,
  muted,
} = ui;

/**
 * The shop's own front page.
 *
 * The four figures the platform dashboard shows, then the two things a
 * shopkeeper does something about: what is paid and still sitting here, and
 * what actually sells. The second is not available anywhere else without
 * reading every order.
 *
 * Bars are divs. A charting library would be a dependency in a bundle
 * customers download, for six rectangles.
 */

interface ShopDashboard {
  figures: {
    label: string;
    value: number | string;
    kind?: "money" | "count" | "text";
    tone?: "plain" | "good" | "bad";
  }[];
  months: { month: string; soldCents: number }[];
  waiting: {
    id: string;
    number: string;
    customerName: string | null;
    totalCents: number;
    currency: string;
    placedAt: string;
  }[];
  best: { name: string; soldCents: number; units: number }[];
  cannotTakePayments: boolean;
}

export function ShopDashboard() {
  const { data, isLoading, error } = useQuery({
    queryKey: ["shop", "dashboard"],
    queryFn: () => api<ShopDashboard>("/api/shop/dashboard"),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const bestPeak = Math.max(1, ...data.best.map((b) => b.soldCents));

  return (
    <Page>
      {data.cannotTakePayments ? (
        <Card>
          <SectionHeading>Your shop can't take payments yet</SectionHeading>
          <p className="text-sm" style={muted}>
            Products are on sale, but no payment processor is connected, so
            shoppers can't check out. Connect one in Settings, under
            Connections.
          </p>
        </Card>
      ) : null}
      <div className="grid gap-(--gap-stack) sm:grid-cols-4">
        {data.figures.map((figure) => (
          <Card key={figure.label}>
            <StatFigure
              label={figure.label}
              value={
                figure.kind === "money" && typeof figure.value === "number"
                  ? formatMoney(figure.value)
                  : String(figure.value)
              }
              tone={figure.tone}
            />
          </Card>
        ))}
      </div>

      {data.months.length > 0 ? (
        <Card>
          <SectionHeading>Taken by month</SectionHeading>
          {/*
            Core's chart, not six rectangles of our own.
            
            This was a flex row of divs with a comment defending it — rightly,
            against adding a charting library. What it was missing is everything
            Core's has: a bar a keyboard can read the figure off, the series as
            one sentence for a screen reader, and now a bar that opens the orders
            behind it. None of that is a dependency; it was already on the page.
          */}
          <charts.Bars
            format={ui.briefMoney}
            points={data.months.map((month) => ({
              label: ui.monthLabel(month.month),
              value: month.soldCents,
              display: formatMoney(month.soldCents),
              goLabel: `open the orders for ${ui.monthLabel(month.month)}`,
              go: () =>
                open({
                  moduleId: "shop-orders",
                  title: "Orders",
                  intent: listUi.filterIntent(listUi.monthRange(month.month)),
                }),
            }))}
          />
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Paid, waiting to go out</SectionHeading>
          {data.waiting.length === 0 ? (
            <p className="text-sm" style={muted}>
              Nothing waiting. Everything paid for has been sent.
            </p>
          ) : (
            <ul className="flex flex-col gap-(--gap-tight) text-sm">
              {data.waiting.map((order) => (
                <li
                  key={order.id}
                  className="flex flex-wrap gap-(--gap-toolbar)"
                >
                  <span className="font-medium">{order.number}</span>
                  <span className="truncate">{order.customerName ?? "—"}</span>
                  <span style={muted}>{formatDate(order.placedAt)}</span>
                  <span className="ml-auto money">
                    {formatMoney(order.totalCents, order.currency)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <SectionHeading>What sells</SectionHeading>
          {data.best.length === 0 ? (
            <p className="text-sm" style={muted}>
              Nothing sold yet in the last six months.
            </p>
          ) : (
            <ul className="flex flex-col gap-(--gap-toolbar) text-sm">
              {data.best.map((line) => (
                <li key={line.name}>
                  <div className="flex gap-(--gap-toolbar)">
                    <span className="truncate">{line.name}</span>
                    <span className="ml-auto" style={muted}>
                      {line.units}
                    </span>
                    <span className="money w-24 text-right">
                      {formatMoney(line.soldCents)}
                    </span>
                  </div>
                  {/* By what it earned, not by how many moved: counting units
                      makes the cheapest thing the best seller, which is true
                      and useless when deciding what to reorder. */}
                  <span
                    className="mt-0.5 block rounded-full"
                    style={{
                      width: `${Math.round((line.soldCents / bestPeak) * 100)}%`,
                      height: 4,
                      background: "var(--color-brand-500)",
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Page>
  );
}
