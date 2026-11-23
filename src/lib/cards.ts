// Share cards drawn in the browser (1200 x 675, drawn at 2x). Same look as the privacy score card on the site.
// Neither card ever shows the main wallet or the payer.
import { formatEthExact, prettyDate, type Receipt } from './receipt-core';

const INK = '#0B0B0B';
const PAPER = '#F4F4F0';
const GRAPHITE = '#8A8A85';
const W = 1200;
const H = 675;

const mono = (size: number) => `400 ${size}px "JetBrains Mono Variable", ui-monospace, monospace`;
const tight = (size: number) => `600 ${size}px "Inter Tight Variable", "Inter Variable", sans-serif`;
const sans = (size: number) => `400 ${size}px "Inter Variable", sans-serif`;

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function base(): Promise<[HTMLCanvasElement, CanvasRenderingContext2D | null]> {
  await Promise.all([
    document.fonts.load('600 120px "Inter Tight Variable"'),
    document.fonts.load('400 26px "Inter Variable"'),
    document.fonts.load('400 21px "JetBrains Mono Variable"'),
  ]).catch(() => undefined);
  const c = document.createElement('canvas');
  c.width = W * 2;
  c.height = H * 2;
  const g = c.getContext('2d');
  if (!g) return [c, null];
  g.scale(2, 2);
  g.fillStyle = INK;
  g.fillRect(0, 0, W, H);
  g.textBaseline = 'alphabetic';
  return [c, g];
}

/** Largest font size (down to `min`) at which `text` fits in `maxW`. */
function fit(g: CanvasRenderingContext2D, text: string, font: (n: number) => string, start: number, min: number, maxW: number) {
  let n = start;
  for (; n > min; n -= 4) {
    g.font = font(n);
    if (g.measureText(text).width <= maxW) break;
  }
  g.font = font(n);
  return n;
}

function footer(g: CanvasRenderingContext2D, left: string, right: string) {
  g.strokeStyle = 'rgba(244,244,240,0.16)';
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(72, 580);
  g.lineTo(W - 72, 580);
  g.stroke();
  g.fillStyle = PAPER;
  g.font = sans(26);
  g.fillText(left, 72, 628);
  g.font = mono(21);
  g.fillStyle = GRAPHITE;
  g.fillText(right, W - 72 - g.measureText(right).width, 627);
}

const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/** The receipt card: handle, amount, day, what was checked. Not the main wallet, not the payer. */
export async function drawReceiptCard(r: Receipt, markUrl: string): Promise<HTMLCanvasElement> {
  const [c, g] = await base();
  if (!g) return c;
  const mark = await loadImage(markUrl);
  if (mark) {
    g.globalAlpha = 0.9;
    g.drawImage(mark, W - 72 - 120, 56, 120, 120);
    g.globalAlpha = 1;
  }
  g.fillStyle = GRAPHITE;
  g.font = mono(20);
  g.fillText('EPHEMERAL  ·  UNLINKED RECEIPT', 72, 100);

  g.fillStyle = PAPER;
  const handle = `@${r.handle}`;
  fit(g, handle, tight, 112, 48, W - 144 - 140);
  g.fillText(handle, 66, 236);

  g.font = tight(52);
  g.fillText(`received ${formatEthExact(r.amountWei)} ETH`, 70, 318);
  g.fillStyle = GRAPHITE;
  g.font = sans(28);
  g.fillText(`on a one-time address · ${prettyDate(r.date)}`, 72, 372);

  g.font = mono(21);
  const rows: [string, string][] = [
    ['signed', `by the one-time address ${short(r.oneTime)}`],
    ['checked', 'payment and announcement, on chain'],
    ['not shown', 'the main wallet'],
  ];
  rows.forEach(([k, v], i) => {
    const y = 452 + i * 36;
    g.fillStyle = GRAPHITE;
    g.fillText(k.padEnd(11, ' '), 72, y);
    g.fillStyle = PAPER;
    g.fillText(v, 72 + g.measureText('x'.repeat(11)).width, y);
  });

  footer(g, 'Get your own private link', 'ephemeral.money/receipt');
  return c;
}

/** The pay card: name (optional), one line, and a QR of the pay link. */
export async function drawPayCard(handle: string, qrDataUrl: string, markUrl: string): Promise<HTMLCanvasElement> {
  const [c, g] = await base();
  if (!g) return c;
  const qr = qrDataUrl ? await loadImage(qrDataUrl) : null;
  const mark = await loadImage(markUrl);
  g.fillStyle = GRAPHITE;
  g.font = mono(20);
  g.fillText('EPHEMERAL  ·  PAY ME PRIVATELY', 72, 100);

  g.fillStyle = PAPER;
  const title = handle ? `@${handle}` : 'Pay me privately.';
  fit(g, title, tight, 104, 44, 600);
  g.fillText(title, 66, 220);
  if (handle) {
    g.font = tight(52);
    g.fillText('Pay me privately.', 70, 296);
  }
  g.fillStyle = GRAPHITE;
  g.font = sans(28);
  const y0 = handle ? 360 : 300;
  g.fillText('Every payment lands on a new address', 72, y0);
  g.fillText('that only I can find.', 72, y0 + 40);
  g.fillText('My main wallet stays out of it.', 72, y0 + 80);

  if (qr) {
    const s = 380;
    const x = W - 72 - s;
    const y = 128;
    g.fillStyle = PAPER;
    g.beginPath();
    g.roundRect(x - 14, y - 14, s + 28, s + 28, 22);
    g.fill();
    g.drawImage(qr, x, y, s, s);
  } else if (mark) {
    g.drawImage(mark, W - 72 - 300, 140, 300, 300);
  }

  footer(g, 'Scan to pay · get your own private link', 'ephemeral.money');
  return c;
}

export function canvasToBlob(c: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
}

/** Saves a canvas as a PNG file through a temporary link. */
export async function downloadCanvas(c: HTMLCanvasElement, name: string) {
  const blob = await canvasToBlob(c);
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Native share sheet with the image when the browser supports files (phones). False when it does not. */
export async function shareCanvas(c: HTMLCanvasElement, name: string, text: string): Promise<boolean> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (!nav.share || !nav.canShare) return false;
  const blob = await canvasToBlob(c);
  if (!blob) return false;
  const data: ShareData = { files: [new File([blob], name, { type: 'image/png' })], text };
  if (!nav.canShare(data)) return false;
  try {
    await nav.share(data);
  } catch {
    // dismissed
  }
  return true;
}
