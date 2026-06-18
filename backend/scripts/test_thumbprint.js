const crypto = require('crypto');
const fs = require('fs');

const oldPem = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAkopOHhgc5Ht3cFxQ4M+6
OcSJPWswixoSYXlMQEXEbDK1CLjS1cNklnvb/jE6ac8nqwyiqmbULyIyy3reI2NP
V7lzqtfUEfBehrlY66fne+9Kmf/1IwWyVX+sWnjjurF3l8X7PVyzZwPQWgWaNsov
mROjKx/7zm4VsVt9lAchJciUg90oHzVXYAdAlnrZwKTNQOCcSOvpPnBM2UZ9K0In
4pt0ts0n/fXwEXvMPpk/r6lW+opownRUwMyeP3DRlPpUJaVY8IxINjvKJp15gbJ4
5i8mxsJtr18n+uXij2pcf6O2JiN2QIKVr08KpOmy28WAQxxMe1g02mSV6eIVH5k3
AQIDAQAB
-----END PUBLIC KEY-----`;

const pubKey = crypto.createPublicKey(oldPem);
const jwk = pubKey.export({ format: 'jwk' });

const thumbprintData = {
    e: jwk.e,
    kty: jwk.kty,
    n: jwk.n
};

const jsonString = JSON.stringify(thumbprintData);
const hash = crypto.createHash('sha256').update(jsonString).digest();
const kid = hash.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

console.log("Calculated KID:", kid);
console.log("Expected KID:   ApK1q2LSFiLq9jtOGzwwZ8uFzZtJJMPZhciD2MIllAc");
