import { PageHeader } from "@/components/page-header";
import { AnalyticsPanel } from "@/components/analytics-panel";

export default function Insights() {
  return (
    <>
      <PageHeader title="Insights" description="How much came in, what spam protection caught, and how email copies went." />
      <AnalyticsPanel />
    </>
  );
}
