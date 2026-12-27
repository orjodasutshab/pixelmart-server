import { v2 as cloudinary } from 'cloudinary';

// The SDK reads its credentials from the CLOUDINARY_URL environment variable.
export const isCloudStorage = () => Boolean(process.env.CLOUDINARY_URL?.startsWith('cloudinary://'));

function upload(buffer: Buffer, options: Record<string, unknown>): Promise<{ secure_url: string }> {
  return new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(options, (err, result) => (err || !result ? reject(new Error(err?.message || 'Upload failed.')) : resolve(result)))
      .end(buffer);
  });
}

export async function uploadPrivateFile(buffer: Buffer, key: string): Promise<void> {
  await upload(buffer, { resource_type: 'raw', type: 'authenticated', public_id: key });
}

export async function uploadPublicImage(buffer: Buffer): Promise<string> {
  return (await upload(buffer, { resource_type: 'image', folder: 'pixelmart' })).secure_url;
}

export async function fetchPrivateFile(key: string): Promise<Buffer | null> {
  const url = cloudinary.utils.private_download_url(key, '', {
    resource_type: 'raw',
    type: 'authenticated',
    expires_at: Math.floor(Date.now() / 1000) + 60,
  });
  const res = await fetch(url);
  return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
}
