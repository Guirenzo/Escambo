/**
 * Avisos push no navegador (ADR 52): assinatura por aparelho. O service worker (/sw.js) mostra o
 * aviso; aqui ficam o registro, a assinatura e as contas puras que os testes cobrem.
 */

/**
 * A janela de silêncio (ADR 54), espelho de apps/api/src/modules/notifications/quiet-hours.ts:
 * mudou lá, muda aqui. Só informativo — quem decide reter é o servidor.
 */
export interface QuietWindow {
  start: number;
  end: number;
}

/** [start, end): 22 → 7 silencia de 22:00 a 06:59; início maior que o fim cruza a meia-noite. */
export function inQuietWindow(hour: number, window: QuietWindow | null): boolean {
  if (!window) return false;
  const { start, end } = window;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/** Hora cheia (0 a 23) de agora no fuso da conta. */
export function hourNowIn(timeZone: string, now: Date = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now),
  );
}

/** O que a tela mostra: cada estado tem uma frase e um botão diferentes. */
export type PushState = 'server-off' | 'unsupported' | 'denied' | 'on' | 'off';

/** Chave VAPID em base64url (como a API devolve) no formato que o PushManager aceita. */
export function urlBase64ToUint8Array(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.padEnd(base64url.length + ((4 - (base64url.length % 4)) % 4), '=');
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * O endpoint da última assinatura feita nesta máquina. Guardado porque sair da conta precisa
 * avisar a API antes de a sessão ser apagada, e ler a assinatura do navegador é assíncrono.
 */
const ENDPOINT_KEY = 'escambo.push.endpoint';

// Guarda no localStorage o endpoint da assinatura deste aparelho (null apaga).
export function rememberDeviceEndpoint(endpoint: string | null): void {
  try {
    if (endpoint) localStorage.setItem(ENDPOINT_KEY, endpoint);
    else localStorage.removeItem(ENDPOINT_KEY);
  } catch {
    /* navegador sem armazenamento: o aparelho ainda desassina localmente */
  }
}

// Lê o endpoint guardado (null se não há ou se o navegador bloqueia o localStorage).
export function lastDeviceEndpoint(): string | null {
  try {
    return localStorage.getItem(ENDPOINT_KEY);
  } catch {
    return null;
  }
}

/**
 * A assinatura guardada foi feita com esta chave VAPID? Se o servidor trocou de chave, o
 * navegador recusa assinar de novo por cima da antiga (InvalidStateError): é preciso desfazer
 * a assinatura velha antes.
 */
export function sameServerKey(current: ArrayBuffer | null | undefined, publicKey: string): boolean {
  if (!current) return false;
  const expected = urlBase64ToUint8Array(publicKey);
  const actual = new Uint8Array(current);
  if (actual.length !== expected.length) return false;
  return actual.every((byte, i) => byte === expected[i]);
}

/**
 * Estado a partir do que o servidor manda, do que o navegador oferece e do que já está assinado
 * neste aparelho. Servidor sem o canal ligado manda em tudo: nada que o navegador faça vai render
 * aviso, então a tela explica em vez de oferecer.
 */
export function pushStateOf(
  supported: boolean,
  permission: NotificationPermission,
  subscribed: boolean,
  serverOn = true,
): PushState {
  if (!serverOn) return 'server-off';
  if (!supported) return 'unsupported';
  if (permission === 'denied') return 'denied';
  return subscribed ? 'on' : 'off';
}

// O navegador tem o que o push precisa: service worker, PushManager e Notification.
export const pushSupported = (): boolean =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

/** Registra o service worker uma vez por aba e devolve o registro pronto. */
export async function ensureServiceWorker(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register('/sw.js');
  return navigator.serviceWorker.ready;
}

/** A assinatura deste aparelho, se já existir. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** A assinatura como a API a recebe. */
export interface DeviceSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Pede permissão (se ainda não respondida) e assina este aparelho com a chave da API. */
export async function subscribeDevice(publicKey: string): Promise<DeviceSubscription> {
  // Pede a permissão só se a pessoa ainda não respondeu; negada, para aqui com erro.
  const permission =
    Notification.permission === 'default'
      ? await Notification.requestPermission()
      : Notification.permission;
  if (permission !== 'granted') throw new Error('Permissão de avisos negada no navegador');
  // Registra o service worker e vê se este aparelho já tem assinatura.
  const registration = await ensureServiceWorker();
  const existing = await registration.pushManager.getSubscription();
  // Assinatura de uma chave antiga não serve e ainda atrapalha a nova: desfaz e assina de novo.
  if (existing && !sameServerKey(existing.options?.applicationServerKey, publicKey)) {
    await existing.unsubscribe().catch(() => undefined);
  }
  const subscription =
    existing && sameServerKey(existing.options?.applicationServerKey, publicKey)
      ? existing
      : await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
  // Confere se vieram o endpoint e as duas chaves; guarda o endpoint e devolve como a API quer.
  const json = subscription.toJSON();
  const keys = json.keys ?? {};
  if (!json.endpoint || !keys.p256dh || !keys.auth) {
    throw new Error('O navegador não devolveu a assinatura completa');
  }
  rememberDeviceEndpoint(json.endpoint);
  return { endpoint: json.endpoint, p256dh: keys.p256dh, auth: keys.auth };
}
