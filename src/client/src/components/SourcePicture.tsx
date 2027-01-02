import { useState, type ReactNode } from 'react';
import { sourceImageUrl, untrustedImgProps } from '../lib/safe-url';

/** A picture from a source. Where there is none, or it does not load, it shows the sign inside it. */
export function SourcePicture({ url, alt = '', className, children }: {
  url: string | null | undefined;
  alt?: string;
  className: string;
  children: ReactNode;
}) {
  const src = sourceImageUrl(url);
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || src === failed) return <>{children}</>;
  return <img {...untrustedImgProps} src={src} alt={alt} className={className} onError={() => setFailed(src)} />;
}
