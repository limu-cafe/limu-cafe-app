import { createHash } from 'node:crypto';

const rasterDataUrl = /^data:(image\/(?:jpeg|png|webp|gif|avif));base64,([a-z0-9+/]+={0,2})$/i;

export function inlineCatalogImage(source: string | null | undefined) {
  if (!source) return null;
  const match = rasterDataUrl.exec(source);
  if (!match || match[2].length % 4 === 1) return null;
  return {
    contentType: match[1].toLowerCase(),
    encoded: match[2],
    version: createHash('sha256').update(source).digest('hex').slice(0, 24),
  };
}

export function catalogImageUrl(itemId: string, source?: string) {
  const image = inlineCatalogImage(source);
  return image ? `/api/items/${itemId}/image?v=${image.version}` : source;
}
