export function configuredHyperdrive(selected: any): string {
  const bindings = selected?.hyperdrive;
  if (!Array.isArray(bindings) || bindings.length !== 1 || bindings[0].binding !== 'HYPERDRIVE' ||
      !/^[a-f0-9]{32}$/.test(bindings[0].id ?? '')) throw new Error('An existing environment Hyperdrive ID is required');
  return bindings[0].id;
}
export function verifyHyperdrive(settings: any, hyperdrive: any, id: string): void {
  const bindings = Array.isArray(settings?.bindings) ? settings.bindings.filter((b: any) => b.name === 'HYPERDRIVE') : [];
  if (bindings.length !== 1 || bindings[0].type !== 'hyperdrive' || bindings[0].id !== id)
    throw new Error('Remote Hyperdrive binding differs or is missing');
  if (hyperdrive?.id !== id) throw new Error('Hyperdrive identity mismatch');
  if (hyperdrive?.caching?.disabled !== true) throw new Error('Hyperdrive caching must be disabled');
}
