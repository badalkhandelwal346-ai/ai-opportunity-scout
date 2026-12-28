import { OpportunityMatchDetailView } from '@/components/OpportunityMatchDetailView';

export default async function OpportunityDetailPage({
  params,
}: {
  params: Promise<{ opportunityId: string }>;
}) {
  const { opportunityId } = await params;
  return <OpportunityMatchDetailView opportunityId={opportunityId} />;
}
