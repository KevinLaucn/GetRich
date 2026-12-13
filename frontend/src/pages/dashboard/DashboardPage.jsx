import { OrderOverview } from './components/OrderOverview';

export function DashboardPage({ profile }) {
  return (
    <div className="@container min-w-0">
      <div className="grid min-w-0 grid-cols-1 gap-4 @3xl:grid-cols-3">
        <OrderOverview profile={profile} />
      </div>
    </div>
  );
}
