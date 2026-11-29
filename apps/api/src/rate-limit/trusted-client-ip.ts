import { BlockList, isIP } from 'node:net';

export function trustedProxyCidrs():string[] {
  const cidrs=(process.env.TRUSTED_PROXY_CIDRS??'').split(',').map(value=>value.trim()).filter(Boolean);
  for (const cidr of cidrs) {
    const [address='',bits='',...extra]=cidr.split('/');
    const version=isIP(address);
    if (!version || !/^[1-9][0-9]*$/.test(bits) || Number(bits)>(version===4?32:128) || extra.length) {
      throw new Error('INVALID_TRUSTED_PROXY_CIDRS');
    }
  }
  return cidrs;
}

export function trustedClientIp(remote:string|undefined, forwarded:string|string[]|undefined):string {
  if (!remote || !isIP(remote)) return 'unknown';
  const proxy=new BlockList();
  for (const cidr of trustedProxyCidrs()) {
    const [ip,bits]=cidr.split('/') as [string,string];
    proxy.addSubnet(ip,Number(bits),isIP(ip)===4?'ipv4':'ipv6');
  }
  if (typeof forwarded!=='string' || forwarded.length>4096) return remote;
  const chain=forwarded.split(',').map(value=>value.trim());
  const canonical=(address:string)=>address.replace(/^::ffff:(?=\d+\.)/i,'');
  let client=canonical(remote);
  for (let index=chain.length-1;index>=0;index--) {
    if (!proxy.check(client,isIP(client)===4?'ipv4':'ipv6')) break;
    const previous=chain[index]!;
    if (!isIP(previous)) break;
    client=canonical(previous);
  }
  return client.replace(/^::ffff:(?=\d+\.)/i,'');
}
