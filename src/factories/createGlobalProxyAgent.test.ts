import type {
  IncomingMessage,
  IncomingHttpHeaders,
} from 'http';
import http from 'http';
import https from 'https';
import net from 'net';
import type {
  Duplex,
} from 'stream';
import type {
  TLSSocket,
} from 'tls';
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'vitest';
import axios from 'axios';
import getPort from 'get-port';
import got from 'got';
import pem from 'pem';
import makeRequest from 'request';
import {
  stub,
} from 'sinon';
import createGlobalProxyAgent from './createGlobalProxyAgent';

type ProxyServerType = {
  port: number,
  stop: () => void,
  url: string,
};

type HttpServerType = {
  stop: () => void,
  url: string,
};

type HttpsServerType = {
  port: number,
  stop: () => void,
  url: string,
};

type ProxyRules = {
  beforeSendRequest?: (requestDetail: {
    requestOptions: {
      headers: Record<string, string>,
    },
    url: string,
  }) => {
    response: {
      body: string,
      header: Record<string, string>,
      statusCode: number,
    },
  },
  onConnect?: (request: http.IncomingMessage) => void,
  // Replaces the default CONNECT response. openTunnel() connects to the HTTPS server, writes `connectResponse`, then pipes both ends.
  writeConnectResponse?: (clientSocket: Duplex, openTunnel: (connectResponse: string) => void) => void,
};

const defaultHttpAgent = http.globalAgent;
const defaultHttpsAgent = https.globalAgent;

// Backup original value of NODE_TLS_REJECT_UNAUTHORIZED
// oxlint-disable-next-line node/no-process-env
const defaultNodeTlsRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

let lastPort = 3_000;

let localProxyServers: ProxyServerType[] = [];
let localHttpServers: HttpServerType[] = [];
let localHttpsServers: HttpsServerType[] = [];
let generatedCerts: {
  cert: string,
  key: string,
} | null = null;

const getNextPort = (): Promise<number> => {
  return getPort({
    port: getPort.makeRange(lastPort++, 3_500),
  });
};

// Generate self-signed certificates for HTTPS testing
const generateCertificates = (): Promise<{
  cert: string,
  key: string,
}> => {
  return new Promise((resolve, reject) => {
    if (generatedCerts) {
      resolve(generatedCerts);

      return;
    }

    pem.createCertificate({altNames: ['example.test', '127.0.0.1'], commonName: 'example.test', days: 1, selfSigned: true}, (error, keys) => {
      if (error) {
        reject(error);

        return;
      }

      generatedCerts = {cert: keys.certificate, key: keys.serviceKey};
      resolve(generatedCerts);
    });
  });
};

beforeAll(async () => {
  // Pre-generate certificates
  await generateCertificates();
});

beforeEach(() => {
  http.globalAgent = defaultHttpAgent;
  https.globalAgent = defaultHttpsAgent;
});

afterEach(() => {
  for (const localProxyServer of localProxyServers) {
    localProxyServer.stop();
  }

  localProxyServers = [];

  for (const localHttpServer of localHttpServers) {
    localHttpServer.stop();
  }

  localHttpServers = [];

  for (const localHttpsServer of localHttpsServers) {
    localHttpsServer.stop();
  }

  localHttpsServers = [];

  // Reset NODE_TLS_REJECT_UNAUTHORIZED to original value
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = defaultNodeTlsRejectUnauthorized;
});

type HttpResponseType = {
  body: string,
  headers: IncomingHttpHeaders,
  statusCode: number,
};

const createHttpResponseResolver = (resolve: (response: HttpResponseType) => void) => {
  return (response: IncomingMessage) => {
    let body = '';

    response.on('data', (data) => {
      body += data;
    });

    response.on('end', () => {
      if (!response.headers) {
        throw new Error('response.headers is not defined');
      }

      if (!response.statusCode) {
        throw new Error('response.statusCode is not defined');
      }

      resolve({
        body,
        headers: response.headers,
        statusCode: response.statusCode,
      });
    });
  };
};

// Create a local HTTPS server for CONNECT tunnel targets
const createHttpsServer = async (): Promise<HttpsServerType> => {
  const port = await getNextPort();
  const certs = await generateCertificates();

  const localHttpsServer: HttpsServerType = await new Promise((resolve) => {
    const httpsServer = https.createServer({
      cert: certs.cert,
      key: certs.key,
    }, (request, response) => {
      const respond = () => {
        response.writeHead(200, {
          'content-type': 'text/plain',
          'x-servername': String((request.socket as TLSSocket).servername),
        });
        response.end('OK');
      };

      // Responds after the 300 ms socketConnectionTimeout of the idle-tunnel test.
      if (request.url === '/slow') {
        setTimeout(respond, 1_000);
      } else {
        respond();
      }
    });

    httpsServer.listen(port, '127.0.0.1', () => {
      resolve({
        port,
        stop: () => {
          httpsServer.close();
        },
        url: 'https://127.0.0.1:' + port,
      });
    });
  });

  localHttpsServers.push(localHttpsServer);

  return localHttpsServer;
};

// Create a simple HTTP proxy server that can handle both HTTP requests and HTTPS CONNECT tunneling
const createProxyServer = async (rules?: ProxyRules): Promise<ProxyServerType & {
  httpsServer?: HttpsServerType,
}> => {
  const port = await getNextPort();

  // Create an HTTPS server that the proxy will tunnel to for CONNECT requests
  const httpsServer = await createHttpsServer();

  const localProxyServer: ProxyServerType & {
    httpsServer?: HttpsServerType,
  } = await new Promise((resolve) => {
    const proxyServer = http.createServer((request, response) => {
      // Handle regular HTTP proxy requests
      if (rules?.beforeSendRequest) {
        const result = rules.beforeSendRequest({
          requestOptions: {
            headers: request.headers as Record<string, string>,
          },
          url: request.url as string,
        });

        response.writeHead(result.response.statusCode, result.response.header);
        response.end(result.response.body);
      } else {
        // Default response
        setTimeout(() => {
          response.writeHead(200, {'content-type': 'text/plain'});
          response.end('OK');
        }, request.url?.endsWith('/slow') ? 1_000 : 0);
      }
    });

    // Handle CONNECT requests for HTTPS tunneling
    proxyServer.on('connect', (request, clientSocket, head) => {
      // Call onConnect hook if provided
      if (rules?.onConnect) {
        rules.onConnect(request);
      }

      let serverSocket: net.Socket | undefined;

      // Connect to the local HTTPS server instead of the requested host
      const openTunnel = (connectResponse: string) => {
        const socket = net.connect(httpsServer.port, '127.0.0.1', () => {
          clientSocket.write(connectResponse);
          socket.write(head);
          socket.pipe(clientSocket);
          clientSocket.pipe(socket);
        });

        socket.on('error', () => {
          clientSocket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        });

        serverSocket = socket;
      };

      clientSocket.on('error', () => {
        serverSocket?.end();
      });

      if (rules?.writeConnectResponse) {
        rules.writeConnectResponse(clientSocket, openTunnel);
      } else {
        openTunnel('HTTP/1.1 200 Connection Established\r\n\r\n');
      }
    });

    proxyServer.listen(port, () => {
      resolve({
        httpsServer,
        port,
        stop: () => {
          proxyServer.close();
        },
        url: 'http://127.0.0.1:' + port,
      });
    });
  });

  localProxyServers.push(localProxyServer);

  return localProxyServer;
};

const createHttpServer = async (): Promise<HttpServerType> => {
  const port = await getNextPort();

  const localHttpServer: HttpServerType = await new Promise((resolve) => {
    const httpServer = http.createServer((request, response) => {
      response.end('DIRECT');
    });

    httpServer.listen(port, () => {
      resolve({
        stop: () => {
          httpServer.close();
        },
        url: 'http://127.0.0.1:' + port,
      });
    });
  });

  localHttpServers.push(localHttpServer);

  return localHttpServer;
};

test('proxies HTTP request', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get('http://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTP request with proxy-authorization header', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const beforeSendRequest = stub().callsFake(() => {
    return {
      response: {
        body: 'OK',
        header: {'content-type': 'text/plain'},
        statusCode: 200,
      },
    };
  });

  const proxyServer = await createProxyServer({
    beforeSendRequest,
  });

  globalProxyAgent.HTTP_PROXY = 'http://foo@127.0.0.1:' + proxyServer.port;

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get('http://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');

  expect(beforeSendRequest.firstCall.args[0].requestOptions.headers['proxy-authorization']).toBe('Basic Zm9v');
});

test('proxies HTTP request with decoded percent-encoded proxy-authorization credentials', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const beforeSendRequest = stub().callsFake(() => {
    return {
      response: {
        body: 'OK',
        header: {'content-type': 'text/plain'},
        statusCode: 200,
      },
    };
  });

  const proxyServer = await createProxyServer({
    beforeSendRequest,
  });

  globalProxyAgent.HTTP_PROXY = 'http://me%40corp:p%3Ass@127.0.0.1:' + proxyServer.port;

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get('http://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');

  expect(beforeSendRequest.firstCall.args[0].requestOptions.headers['proxy-authorization']).toBe('Basic ' + Buffer.from('me@corp:p:ss').toString('base64'));
});

test('proxies HTTP request that already uses an absolute https:// path', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const beforeSendRequest = stub().callsFake(() => {
    return {
      response: {
        body: 'OK',
        header: {'content-type': 'text/plain'},
        statusCode: 200,
      },
    };
  });

  const proxyServer = await createProxyServer({
    beforeSendRequest,
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  // e.g. axios handling HTTPS_PROXY itself sends https:// requests in absolute-form over plain HTTP
  const response: HttpResponseType = await new Promise((resolve) => {
    http.get({
      host: '127.0.0.1',
      path: 'https://example.org/',
      port: 8_000,
    }, createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');

  expect(beforeSendRequest.firstCall.args[0].url).toBe('https://example.org/');
});

test('proxies HTTP request to a literal IPv6 address with the address in brackets', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const beforeSendRequest = stub().callsFake(() => {
    return {
      response: {
        body: 'OK',
        header: {'content-type': 'text/plain'},
        statusCode: 200,
      },
    };
  });

  const proxyServer = await createProxyServer({
    beforeSendRequest,
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    http.get('http://[::1]:8000/', createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');

  expect(beforeSendRequest.firstCall.args[0].url).toBe('http://[::1]:8000/');
});

test('proxies HTTP request to a literal IPv6 address that NO_PROXY does not match', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  globalProxyAgent.NO_PROXY = 'example.org';

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    http.get('http://[::1]:8000/', createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = undefined', async () => {
  // oxlint-disable-next-line node/no-process-env
  const {NODE_TLS_REJECT_UNAUTHORIZED, ...restEnvironments} = process.env; // oxlint-disable-line @typescript-eslint/no-unused-vars
  // oxlint-disable-next-line node/no-process-env
  process.env = restEnvironments;
  // oxlint-disable-next-line node/no-process-env
  process.env.GLOBAL_AGENT_FORCE_GLOBAL_AGENT = 'true';
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(true);

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get('http://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = null', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 'null';
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(false);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = 1', async () => {
  // @ts-expect-error it is expected as we wanted to set process variable with int
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 1;
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(true);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = 0', async () => {
  // @ts-expect-error it is expected as we wanted to set process variable with int
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 0;
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(false);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = true', async () => {
  // @ts-expect-error it is expected as we wanted to set process variable with boolean
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = true;
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(true);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = false', async () => {
  // @ts-expect-error it is expected as we wanted to set process variable with boolean
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = false;
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(false);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = yes', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 'yes';
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(true);
});

test('Test reject unauthorized variable when NODE_TLS_REJECT_UNAUTHORIZED = no', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 'no';
  const globalProxyAgent = createGlobalProxyAgent();
  const proxyServer = await createProxyServer();
  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const globalAgent: any = https.globalAgent;
  expect(globalAgent.getRejectUnauthorized()).toBe(false);
});

test('Test addCACertificates and clearCACertificates methods', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.ca).toBe(undefined);
  globalAgent.addCACertificates(['test-ca-certficate1', 'test-ca-certficate2']);
  globalAgent.addCACertificates(['test-ca-certficate3']);
  const result = ['test-ca-certficate1', 'test-ca-certficate2', 'test-ca-certficate3'];
  expect(globalAgent.ca.length).toBe(result.length);
  expect(JSON.stringify(globalAgent.ca)).toBe(JSON.stringify(result));
  globalAgent.clearCACertificates();
  expect(globalAgent.ca).toBe(undefined);
});

test('Test addCACertificates when passed ca is a string', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.ca).toBe(undefined);
  globalAgent.addCACertificates('test-ca-certficate1');
  globalAgent.addCACertificates('test-ca-certficate2');
  expect(globalAgent.ca).toBe('test-ca-certficate1test-ca-certficate2');
  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });
  expect(response.body).toBe('OK');
});

test('Test addCACertificates when input ca is a string and existing ca is array', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent({ca: ['test-ca']});

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.ca.length).toBe(1);
  globalAgent.addCACertificates('test-ca-certficate1');
  expect(globalAgent.ca.length).toBe(1);
  expect(JSON.stringify(globalAgent.ca)).toBe(JSON.stringify(['test-ca']));
  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });
  expect(response.body).toBe('OK');
});

test('Test addCACertificates when input ca array is null or undefined', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.ca).toBe(undefined);
  globalAgent.addCACertificates(undefined);
  globalAgent.addCACertificates(null);
  expect(globalAgent.ca).toBe(undefined);
  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });
  expect(response.body).toBe('OK');
});

test('Test initializing ca certificate property while creating global proxy agent', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent({ca: ['test-ca']});

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  const globalAgent: any = https.globalAgent;
  expect(globalAgent.ca.length).toBe(1);
  globalAgent.addCACertificates(['test-ca1']);
  expect(globalAgent.ca.length).toBe(2);
  expect(globalAgent.ca[0]).toBe('test-ca');
  expect(globalAgent.ca[1]).toBe('test-ca1');
  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });
  expect(response.body).toBe('OK');
});

test('proxies HTTPS request', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTPS request with proxy-authorization header', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const onConnect = stub();

  const proxyServer = await createProxyServer({
    onConnect,
  });

  globalProxyAgent.HTTP_PROXY = 'http://foo@127.0.0.1:' + proxyServer.port;

  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');

  expect(onConnect.firstCall.args[0].headers['proxy-authorization']).toBe('Basic Zm9v');
});

test('proxies HTTPS request with decoded percent-encoded proxy-authorization credentials', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const onConnect = stub();

  const proxyServer = await createProxyServer({
    onConnect,
  });

  globalProxyAgent.HTTP_PROXY = 'http://me%40corp:p%3Ass@127.0.0.1:' + proxyServer.port;

  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');

  expect(onConnect.firstCall.args[0].headers['proxy-authorization']).toBe('Basic ' + Buffer.from('me@corp:p:ss').toString('base64'));
});

test('does not produce unhandled rejection when cannot connect to proxy', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const port = await getNextPort();

  globalProxyAgent.HTTP_PROXY = 'http://127.0.0.1:' + port;

  await expect(got('http://127.0.0.1', {retry: 0})).rejects.toThrow();
});

test('proxies HTTPS request with dedicated proxy', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTPS_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve) => {
    https.get('https://127.0.0.1', createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTPS request with SNI and verifies the server certificate', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://example.test', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
  expect(response.headers['x-servername']).toBe('example.test');
});

test('proxies HTTPS request to an IP address and verifies the server certificate', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://127.0.0.1', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTPS request to a literal IPv6 address with the address in brackets in the CONNECT request', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const onConnect = stub();

  const proxyServer = await createProxyServer({
    onConnect,
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://[::1]/', createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');

  expect(onConnect.firstCall.args[0].url).toBe('[::1]:443');
  expect(onConnect.firstCall.args[0].headers.host).toBe('[::1]:443');
});

test('rejects proxied HTTPS request when the server certificate does not match the host', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.org', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toMatchObject({
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  });
});

test('proxies HTTPS request when the proxy writes the CONNECT response in several chunks', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket, openTunnel) => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n');

      setTimeout(() => {
        openTunnel('Proxy-Agent: test\r\n\r\n');
      }, 50);
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://example.test', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
});

test('rejects proxied HTTPS request when the proxy refuses the CONNECT request, whatever its line endings', async () => {
  for (const lineEnding of ['\r\n', '\n']) {
    const globalProxyAgent = createGlobalProxyAgent();

    const proxyServer = await createProxyServer({
      writeConnectResponse: (clientSocket) => {
        clientSocket.end('HTTP/1.1 403 Forbidden' + lineEnding + 'Content-Length: 0' + lineEnding + lineEnding);
      },
    });

    globalProxyAgent.HTTP_PROXY = proxyServer.url;

    await expect(new Promise((resolve, reject) => {
      https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
    })).rejects.toThrow('Proxy server refused connecting to \'example.test:443\' (HTTP/1.1 403 Forbidden)');
  }
});

test('rejects proxied HTTPS request when the proxy answers the CONNECT request with a redirect', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket) => {
      clientSocket.end('HTTP/1.1 302 Found\r\nLocation: http://proxy-login.test/\r\nContent-Length: 0\r\n\r\n');
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toThrow('Proxy server refused connecting to \'example.test:443\' (HTTP/1.1 302 Found)');
});

test('rejects proxied HTTPS request when the proxy closes the connection before the end of the CONNECT response', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket) => {
      clientSocket.end('HTTP/1.1 200 Connection Established\r\n');
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toMatchObject({
    code: 'ECONNRESET',
    message: 'Proxy server closed the connection before answering CONNECT to \'example.test:443\'',
  });
});

test('proxies HTTPS request when the proxy ends the CONNECT response lines with a bare LF', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket, openTunnel) => {
      openTunnel('HTTP/1.1 200 Connection Established\n\n');
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://example.test', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
});

test('rejects proxied HTTPS request when the proxy does not complete the CONNECT response within socketConnectionTimeout', async () => {
  const globalProxyAgent = createGlobalProxyAgent({
    socketConnectionTimeout: 300,
  });

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket) => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n');

      // Keeps the connection busy without ever ending the headers.
      const interval = setInterval(() => {
        clientSocket.write('X');
      }, 100);

      clientSocket.on('close', () => {
        clearInterval(interval);
      });
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toMatchObject({
    code: 'ETIMEDOUT',
    message: 'Proxy server did not establish the tunnel to \'example.test:443\' in time',
  });
});

test('rejects proxied HTTPS request when the CONNECT response headers exceed http.maxHeaderSize', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket) => {
      // 3-byte characters: over the limit in bytes, under it in characters.
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nX-Filler: ' + '€'.repeat(http.maxHeaderSize / 2) + '\r\n');
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toThrow('Proxy server answered CONNECT to \'example.test:443\' with headers larger than ' + http.maxHeaderSize + ' bytes');
});

test('keeps the tunnel open for longer than socketConnectionTimeout once the CONNECT response is complete', async () => {
  const globalProxyAgent = createGlobalProxyAgent({
    socketConnectionTimeout: 300,
  });

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const certs = await generateCertificates();

  const response: HttpResponseType = await new Promise((resolve, reject) => {
    https.get('https://example.test/slow', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTPS request when socketConnectionTimeout is 0 or above the setTimeout() limit', async () => {
  const certs = await generateCertificates();

  for (const socketConnectionTimeout of [0, 2 ** 31]) {
    const globalProxyAgent = createGlobalProxyAgent({
      socketConnectionTimeout,
    });

    // Answers late enough that a timer firing almost immediately would win.
    const proxyServer = await createProxyServer({
      writeConnectResponse: (clientSocket, openTunnel) => {
        setTimeout(() => {
          openTunnel('HTTP/1.1 200 Connection Established\r\n\r\n');
        }, 50);
      },
    });

    globalProxyAgent.HTTP_PROXY = proxyServer.url;

    const response: HttpResponseType = await new Promise((resolve, reject) => {
      https.get('https://example.test', {ca: certs.cert}, createHttpResponseResolver(resolve)).on('error', reject);
    });

    expect(response.body).toBe('OK');
  }
});

test('rejects proxied HTTPS request when the TLS handshake does not complete within socketConnectionTimeout', async () => {
  const globalProxyAgent = createGlobalProxyAgent({
    socketConnectionTimeout: 300,
  });

  const proxyServer = await createProxyServer({
    writeConnectResponse: (clientSocket) => {
      // Opens the tunnel, but never answers the TLS client.
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    },
  });

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  await expect(new Promise((resolve, reject) => {
    https.get('https://example.test', createHttpResponseResolver(resolve)).on('error', reject);
  })).rejects.toMatchObject({
    code: 'ECONNRESET',
  });
});

// The server answers after 1 s: like without a proxy, 'timeout' is emitted and the request goes on.
const getTimeoutEvents = (request: http.ClientRequest): Promise<string[]> => {
  return new Promise((resolve, reject) => {
    const events: string[] = [];

    request.on('timeout', () => {
      events.push('timeout');
    });

    request.on('response', createHttpResponseResolver((response) => {
      events.push(response.body);
      resolve(events);
    }));

    request.on('error', reject);
  });
};

test('emits timeout of a proxied HTTP request', async () => {
  // Shorter than the response time: it must not apply once the proxy is connected.
  const globalProxyAgent = createGlobalProxyAgent({
    socketConnectionTimeout: 600,
  });

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  expect(await getTimeoutEvents(http.get('http://example.test/slow', {timeout: 300}))).toEqual(['timeout', 'OK']);
  expect(await getTimeoutEvents(http.get('http://example.test/slow').setTimeout(300))).toEqual(['timeout', 'OK']);
});

test('emits timeout of a proxied HTTPS request', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const {cert: ca} = await generateCertificates();

  expect(await getTimeoutEvents(https.get('https://example.test/slow', {ca, timeout: 300}))).toEqual(['timeout', 'OK']);
  expect(await getTimeoutEvents(https.get('https://example.test/slow', {ca}).setTimeout(300))).toEqual(['timeout', 'OK']);
});

test('ignores dedicated HTTPS proxy for HTTP urls', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  globalProxyAgent.HTTPS_PROXY = 'http://example.org';

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get('http://127.0.0.1', {}, createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('forwards requests matching NO_PROXY', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();
  const httpServer = await createHttpServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;
  globalProxyAgent.NO_PROXY = '127.0.0.1';

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get(httpServer.url, createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('DIRECT');
});

test('forwards requests that go to a socket', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  // not relevant as traffic shouldn't go through proxy
  globalProxyAgent.HTTP_PROXY = 'localhost:10324';

  const server = http.createServer((request, serverResponse) => {
    serverResponse.writeHead(200);
    serverResponse.write('OK');
    serverResponse.end();
  });

  server.listen('/tmp/test.sock');

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get({
      path: '/endpoint',
      socketPath: '/tmp/test.sock',
    }, createHttpResponseResolver(resolve));
  });

  server.close();

  expect(response.body).toBe('OK');
});

test('proxies HTTP request (using http.get(host))', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response: HttpResponseType = await new Promise((resolve) => {
    http.get({
      host: '127.0.0.1',
    }, createHttpResponseResolver(resolve));
  });

  expect(response.body).toBe('OK');
});

test('proxies HTTP request (using got)', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await got('http://127.0.0.1');

  expect(response.body).toBe('OK');
});

test('proxies HTTPS request (using got)', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await got('https://127.0.0.1');

  expect(response.body).toBe('OK');
});

test('proxies HTTP request (using axios)', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await axios.get('http://127.0.0.1');

  expect(response.data).toBe('OK');
});

test('proxies HTTPS request (using axios)', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await axios.get('https://127.0.0.1');

  expect(response.data).toBe('OK');
});

test('proxies HTTP request (using request)', async () => {
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await new Promise((resolve) => {
    makeRequest('http://127.0.0.1', (error, requestResponse, body) => {
      expect(error).toBe(null);

      resolve(body);
    });
  });

  expect(response).toBe('OK');
});

test('proxies HTTPS request (using request)', async () => {
  // oxlint-disable-next-line node/no-process-env
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const globalProxyAgent = createGlobalProxyAgent();

  const proxyServer = await createProxyServer();

  globalProxyAgent.HTTP_PROXY = proxyServer.url;

  const response = await new Promise((resolve) => {
    makeRequest('https://127.0.0.1', (error, requestResponse, body) => {
      expect(error).toBe(null);

      resolve(body);
    });
  });

  expect(response).toBe('OK');
});
