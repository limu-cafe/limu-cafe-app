import { isObjectId } from '@/lib/admin-objects';
import { inlineCatalogImage } from '@/lib/catalog-image';
import { createAdminClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const version = new URL(request.url).searchParams.get('v');
  if (!isObjectId(id) || !version || !/^[a-f0-9]{24}$/.test(version)) {
    return new Response(null, { status: 404 });
  }

  const { data, error } = await createAdminClient().from('items')
    .select('image_url').eq('id', id).eq('is_available', true).maybeSingle();
  if (error) return new Response(null, { status: 500 });

  const image = inlineCatalogImage(data?.image_url);
  if (!image || image.version !== version) return new Response(null, { status: 404 });

  return new Response(new Uint8Array(Buffer.from(image.encoded, 'base64')), {
    headers: {
      'Content-Type': image.contentType,
      'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
