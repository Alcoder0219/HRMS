import axios from 'axios';
import { API_BASE_URL } from '@services/api/axiosClient.js';
import { ENDPOINTS } from '@services/api/endpoints.js';

/**
 * The public asset QR page's one call.
 *
 * A bare client, not the app's: the page is opened by people with no account,
 * so it sends no token or cookie and never tries to refresh a session.
 */
const publicClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 30_000,
  withCredentials: false,
});

export const verifyAsset = (token) =>
  publicClient
    .get(`${ENDPOINTS.public}/assets/verify/${encodeURIComponent(token)}`)
    .then((response) => response.data?.data ?? null)
    .catch((error) =>
      Promise.reject({
        status: error.response?.status ?? 0,
        message: error.response?.data?.message ?? 'Could not reach the server. Check the connection and try again.',
      }),
    );

export default { verifyAsset };
