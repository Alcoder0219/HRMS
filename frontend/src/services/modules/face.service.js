import axios from 'axios';

import axiosClient, { API_BASE_URL } from '@services/api/axiosClient.js';
import { ENDPOINTS } from '@services/api/endpoints.js';

/**
 * Face recognition attendance.
 *
 * `faceService` is the signed-in side (employees and HR). `kioskService` is a
 * kiosk device: no user session, only the kiosk's own device credential, kept
 * in this browser's local storage after activation.
 */

const url = (path = '') => `${ENDPOINTS.attendance}/face${path}`;

const clean = (params = {}) =>
  Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== ''));

export const faceService = {
  me: () => axiosClient.get(url('/me')),
  challenge: (purpose) => axiosClient.post(url('/challenge'), { purpose }),
  register: (payload) => axiosClient.post(url('/register'), payload),
  punch: (payload) => axiosClient.post(url('/punch'), payload),
  history: (params) => axiosClient.get(url('/history'), { params: clean(params) }),

  assistedRegister: (payload) => axiosClient.post(url('/registrations/assisted'), payload),
  registrations: (params) => axiosClient.get(url('/registrations'), { params: clean(params) }),
  registrationCounts: () => axiosClient.get(url('/registrations/counts')),
  reviewPhoto: (id) => axiosClient.get(url(`/registrations/${id}/photo`), { responseType: 'blob' }),
  approve: (id, note) => axiosClient.post(url(`/registrations/${id}/approve`), { note }),
  reject: (id, note) => axiosClient.post(url(`/registrations/${id}/reject`), { note }),
  suspend: (id, note) => axiosClient.post(url(`/registrations/${id}/suspend`), { note }),
  reactivate: (id, note) => axiosClient.post(url(`/registrations/${id}/reactivate`), { note }),
  requestReRegistration: (id, note) => axiosClient.post(url(`/registrations/${id}/re-register`), { note }),
  removeRegistration: (id, note) => axiosClient.delete(url(`/registrations/${id}`), { data: { note } }),

  kiosks: (params) => axiosClient.get(url('/kiosks'), { params: clean(params) }),
  createKiosk: (payload) => axiosClient.post(url('/kiosks'), payload),
  updateKiosk: (id, payload) => axiosClient.patch(url(`/kiosks/${id}`), payload),
  newActivationCode: (id) => axiosClient.post(url(`/kiosks/${id}/activation-code`)),
  deactivateKiosk: (id) => axiosClient.post(url(`/kiosks/${id}/deactivate`)),
  reactivateKiosk: (id) => axiosClient.post(url(`/kiosks/${id}/reactivate`)),
  revokeKiosk: (id) => axiosClient.post(url(`/kiosks/${id}/revoke`)),
  kioskActivity: (id) => axiosClient.get(url(`/kiosks/${id}/activity`)),

  failures: (params) => axiosClient.get(url('/failures'), { params: clean(params) }),
};

/* ------------------------------------------------------------------ kiosk -- */

const KIOSK_TOKEN_KEY = 'hrms.faceKiosk.token';

export const kioskToken = {
  get: () => {
    try {
      return window.localStorage.getItem(KIOSK_TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set: (token) => window.localStorage.setItem(KIOSK_TOKEN_KEY, token),
  clear: () => window.localStorage.removeItem(KIOSK_TOKEN_KEY),
};

const kioskClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 60_000,
  withCredentials: false,
});

const kioskCall = (config) => {
  const token = kioskToken.get();
  return kioskClient({ ...config, headers: { ...(config.headers ?? {}), ...(token ? { 'X-Face-Kiosk': token } : {}) } })
    .then((response) => response.data?.data ?? null)
    .catch((error) =>
      Promise.reject({
        status: error.response?.status ?? 0,
        code: error.response?.data?.code ?? null,
        message: error.response?.data?.message ?? 'Could not reach the server. Check the connection and try again.',
      }),
    );
};

export const kioskService = {
  activate: (deviceCode, activationCode) => kioskCall({ method: 'post', url: '/face-kiosk/activate', data: { deviceCode, activationCode } }),
  session: () => kioskCall({ method: 'get', url: '/face-kiosk/session' }),
  challenge: () => kioskCall({ method: 'post', url: '/face-kiosk/challenge', data: {} }),
  punch: (payload) => kioskCall({ method: 'post', url: '/face-kiosk/punch', data: payload }),
  signOut: (deviceCode) => kioskCall({ method: 'post', url: '/face-kiosk/sign-out', data: { deviceCode } }),
};

export default faceService;
