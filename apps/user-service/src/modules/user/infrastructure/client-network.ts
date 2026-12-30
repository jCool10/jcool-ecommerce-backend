const V4_IN_V6 = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i;

/** An IPv4 address as is, an IPv6 one as its /64: a device picks a new address inside that at will. */
export function clientNetwork(ip: string): string {
  const address = ip.replace(V4_IN_V6, '');
  if (!address.includes(':')) return address;

  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const omitted = new Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0');
  return [...left, ...omitted, ...right]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':');
}
