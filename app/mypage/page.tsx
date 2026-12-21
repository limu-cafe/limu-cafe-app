import { requireMemberPageSession } from '@/lib/member-session';
import UserLayout from '@/components/layout/UserLayout';
import { createAdminClient } from '@/lib/supabase/server';
import MyPageClient from './MyPageClient';
import { Suspense, type ComponentProps } from 'react';
import DeferredDataPlaceholder from '@/components/user/DeferredDataPlaceholder';
import {
  FAVORITE_ITEM_SELECT_ENHANCED,
  FAVORITE_ITEM_SELECT_LEGACY,
  isMissingItemEnhancementColumns,
} from '@/lib/item-select';

async function MyPageContent({ userId, profile }: {
  userId: string;
  profile: ComponentProps<typeof MyPageClient>['profile'];
}) {
  const adminClient = createAdminClient();

  const [
    initialFavoritesQuery,
    { data: legacyTransferRequests },
  ] = await Promise.all([
    adminClient
      .from('favorite_items')
      .select(FAVORITE_ITEM_SELECT_ENHANCED)
      .eq('user_id', userId)
      .limit(6),
    adminClient
      .from('legacy_transfer_requests')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1),
  ]);

  let favorites = initialFavoritesQuery.data;

  if (isMissingItemEnhancementColumns(initialFavoritesQuery.error)) {
    const legacyFavoritesQuery = await adminClient
      .from('favorite_items')
      .select(FAVORITE_ITEM_SELECT_LEGACY)
      .eq('user_id', userId)
      .limit(6);

    favorites = legacyFavoritesQuery.data;
  }

  return (
    <MyPageClient
      profile={profile}
      favorites={(favorites ?? []) as any}
      latestLegacyTransferRequest={
        legacyTransferRequests?.[0]
          ? {
              ...legacyTransferRequests[0],
              legacy_name: legacyTransferRequests[0].legacy_name ?? null,
              note: legacyTransferRequests[0].note ?? null,
              rejection_reason: legacyTransferRequests[0].rejection_reason ?? null,
            }
          : null
      }
    />
  );
}

export default async function MyPage() {
  const { user, profile } = await requireMemberPageSession();
  const { name, email, avatar_url, balance, deferred_balance, points_balance } = profile;

  const layoutUser = {
    id: user.id,
    name:
      name ??
      user.user_metadata?.full_name ??
      user.user_metadata?.name ??
      user.email ??
      'LIMU Member',
    balance: balance ?? null,
  };

  return (
    <UserLayout initialUser={layoutUser}>
      <Suspense fallback={<DeferredDataPlaceholder blocks={3} titleWidthClassName="w-40" />}>
        <MyPageContent userId={user.id} profile={{ name, email, avatar_url, balance, deferred_balance, points_balance }} />
      </Suspense>
    </UserLayout>
  );
}
