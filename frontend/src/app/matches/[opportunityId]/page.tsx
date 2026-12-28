import { OpportunityMatchDetailView } from '@/components/OpportunityMatchDetailView';

export default async function MatchDetailPage({
  params,
}: {
  params: Promise<{ opportunityId: string }>;
}) {
  const { opportunityId } = await params;
  return <OpportunityMatchDetailView opportunityId={opportunityId} />;
}
