// Vitest setup: garantiza un Web Storage funcional en entornos jsdom.
//
// Node >=23 expone `localStorage`/`sessionStorage` como globals experimentales
// (localStorage devuelve undefined sin --localstorage-file). vitest popula el
// global del worker con las keys de la window jsdom pero filtra las que ya
// existen en el global, asi que el localStorage real de jsdom puede quedar
// fuera y `window.localStorage` termina undefined de forma intermitente.
// Este setup solo actua cuando el storage falta o no es funcional; nunca pisa
// un Storage real de jsdom.

type StorageLike = {
  readonly length: number;
  clear(): void;
  getItem(key: string): string | null;
  key(index: number): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
};

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      const k = String(key);
      return data.has(k) ? (data.get(k) as string) : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(String(key));
    },
    setItem(key: string, value: string) {
      data.set(String(key), String(value));
    },
  };
}

function isFunctionalStorage(value: unknown): value is StorageLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as StorageLike).getItem === 'function' &&
    typeof (value as StorageLike).setItem === 'function'
  );
}

function ensureStorage(name: 'localStorage' | 'sessionStorage', target: object): void {
  const current = (target as Record<string, unknown>)[name];
  if (isFunctionalStorage(current)) {
    return;
  }
  try {
    Object.defineProperty(target, name, {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  } catch {
    // Si la propiedad no es configurable, no hay forma segura de reemplazarla.
  }
}

// Solo aplica en entornos tipo browser (jsdom/happy-dom). En node puro no
// hay window y los tests no dependen de Web Storage.
if (typeof window !== 'undefined') {
  ensureStorage('localStorage', globalThis);
  ensureStorage('sessionStorage', globalThis);
  if (window !== globalThis) {
    ensureStorage('localStorage', window);
    ensureStorage('sessionStorage', window);
  }
}
