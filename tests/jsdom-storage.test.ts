// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

// Guarda de regresion del entorno de test (t_07bb8adf).
//
// Node >= 23 expone localStorage como global experimental: sin
// --localstorage-file la propiedad existe pero su valor es undefined.
// Vitest puebla el global del worker con las keys de la window jsdom
// pero omite las que el global ya posee, asi que el localStorage real
// de jsdom nunca llega y window.localStorage queda undefined.
//
// tests/setup.ts garantiza un Storage usable. Este test falla si
// alguien saca ese setup file o su setupFiles de vite.config.ts.
describe('entorno jsdom: Web Storage funcional', () => {
  it('window.localStorage es un Storage usable', () => {
    expect(window.localStorage).toBeDefined();
    expect(typeof window.localStorage).toBe('object');

    window.localStorage.setItem('periodistapp-test', 'ok');
    expect(window.localStorage.getItem('periodistapp-test')).toBe('ok');
    expect(window.localStorage.getItem('periodistapp-inexistente')).toBeNull();
    window.sessionStorage.setItem("periodistapp-session", "ok");
    expect(window.sessionStorage.getItem("periodistapp-session")).toBe("ok");
  });
});
