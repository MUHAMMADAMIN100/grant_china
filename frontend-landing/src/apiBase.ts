/**
 * 02.12.2026 — адрес сервера для публичных запросов сайта (форма заявки).
 *
 * Было: `VITE_API_URL || 'http://localhost:3001/api'`. В Vercel переменная
 * VITE_API_URL не задана, и в бою форма слала заявку на localhost клиента —
 * «Failed to fetch»; заявок с сайта в базе нет с 20.08.2026.
 *
 * В бою — прямо Railway (CORS для grantchina.tj и www разрешён на сервере),
 * а не `/api`-прокси Vercel: за прокси сервер видит IP Vercel вместо адреса
 * клиента, и лимит «5 заявок в минуту с одного адреса» стал бы общим на всех
 * посетителей сайта. localhost из переменной в боевой сборке не берём — как
 * в studentApi.ts.
 */
const isDev: boolean = !!(import.meta as any).env?.DEV;
const fromEnv: string | undefined = (import.meta as any).env?.VITE_API_URL;

export const PROD_API_URL = 'https://grantchina-production.up.railway.app/api';

export const PUBLIC_API_URL: string = (
  fromEnv && (isDev || !/localhost|127\.0\.0\.1/.test(fromEnv)) ? fromEnv : isDev ? 'http://localhost:3001/api' : PROD_API_URL
).replace(/\/+$/, '');
