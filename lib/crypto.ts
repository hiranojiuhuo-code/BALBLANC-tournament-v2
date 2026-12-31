// PASS_HASH は「運営パスコード」のSHA-256。平文はここには入れない。（参照実装と同一）
export const PASS_HASH = '3386172f9f5f3a8b5a79c6e0a2892d26845d91ed0d4d006bc5f66fe78bbcc752';

export async function sha256hex(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/*
 * 合言葉で文字列を暗号化する。AIのAPIキーを編集する端末どうしで分け合うために使う。
 * データベースに置かれるのは暗号文だけなので、中身を見られても合言葉が無ければ読めない。
 */
const PBKDF2_ITER = 310000;

async function keyFromPass(pass: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

const b64 = (a: Uint8Array) => btoa(String.fromCharCode(...a));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function sealText(pass: string, text: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFromPass(pass, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return ['v1', b64(salt), b64(iv), b64(new Uint8Array(ct))].join('.');
}

// 合言葉が違う・壊れている場合は null
export async function openText(pass: string, box: string): Promise<string | null> {
  try {
    const [ver, salt, iv, ct] = box.split('.');
    if (ver !== 'v1') return null;
    const key = await keyFromPass(pass, unb64(salt));
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct)));
  } catch {
    return null;
  }
}
