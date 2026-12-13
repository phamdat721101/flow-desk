// Strip secrets from any text that may reach logs, the browser or fixtures.
export function makeRedactor(secrets = []) {
  const lits = secrets.filter(s => typeof s === 'string' && s.length >= 8);
  return text => {
    let s = String(text);
    for (const v of lits) s = s.split(v).join('[redacted]');
    return s.replace(/CG-[A-Za-z0-9]{12,}/g, '[redacted]').replace(/(x[-_]cg[-_](?:pro|demo)[-_]api[-_]key["'=:\s]*)[^\s"'&]+/gi, '$1[redacted]');
  };
}
