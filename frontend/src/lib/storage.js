export function save(key, value) {
  try {
    localStorage.setItem('fcj-' + key, JSON.stringify(value));
  } catch {}
}
