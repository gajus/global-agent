import type * as http from 'http';
import type * as https from 'https';
import net from 'net';
import {
  serializeError,
} from 'serialize-error';
import {
  logger,
} from '../Logger';
import type {
  AgentType,
  ConnectionCallbackType,
  ConnectionConfigurationType,
  GetUrlProxyMethodType,
  IsProxyConfiguredMethodType,
  MustUrlUseProxyMethodType,
  ProtocolType,
} from '../types';

const log = logger.child({
  namespace: 'Agent',
});

let requestId = 0;

type AgentRequestOptions = {
  host?: string,
  path?: string,
  port: number,
};

// `https.RequestOptions` is a superset of `http.RequestOptions`.
type RequestOptions = AgentRequestOptions & Omit<https.RequestOptions, keyof AgentRequestOptions>;

abstract class Agent {
  public defaultPort: number;

  public protocol: ProtocolType;

  public fallbackAgent: AgentType;

  public isProxyConfigured: IsProxyConfiguredMethodType;

  public mustUrlUseProxy: MustUrlUseProxyMethodType;

  public getUrlProxy: GetUrlProxyMethodType;

  public socketConnectionTimeout: number;

  public ca: string[] | string | undefined;

  public constructor (
    isProxyConfigured: IsProxyConfiguredMethodType,
    mustUrlUseProxy: MustUrlUseProxyMethodType,
    getUrlProxy: GetUrlProxyMethodType,
    fallbackAgent: AgentType,
    socketConnectionTimeout: number,
    ca: string[] | string | undefined,
  ) {
    this.fallbackAgent = fallbackAgent;
    this.isProxyConfigured = isProxyConfigured;
    this.mustUrlUseProxy = mustUrlUseProxy;
    this.getUrlProxy = getUrlProxy;
    this.socketConnectionTimeout = socketConnectionTimeout;
    this.ca = ca;
  }

  /**
   * This method can be used to append new ca certificates to existing ca certificates
   *
   * @param {string[] | string} ca a ca certificate or an array of ca certificates
   */
  public addCACertificates (ca: string[] | string) {
    if (!ca) {
      log.error('Invalid input ca certificate');
    } else if (this.ca) {
      if (typeof ca === typeof this.ca) {
        // concat valid ca certificates with the existing certificates,
        if (typeof this.ca === 'string') {
          this.ca = this.ca.concat(ca as string);
        } else {
          this.ca = this.ca.concat(ca as string[]);
        }
      } else {
        log.error('Input ca certificate type mismatched with existing ca certificate type');
      }
    } else {
      this.ca = ca;
    }
  }

  /**
   * This method clears existing CA Certificates.
   * It sets ca to undefined
   */
  public clearCACertificates () {
    this.ca = undefined;
  }

  /**
   * Evaluate value for tls reject unauthorized variable
   */
  public getRejectUnauthorized () {
    // oxlint-disable-next-line node/no-process-env
    const rejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    let returnValue = true;
    if (typeof rejectUnauthorized === 'boolean') {
      returnValue = rejectUnauthorized;
    } else if (typeof rejectUnauthorized === 'number') {
      returnValue = rejectUnauthorized === 1;
    } else if (typeof rejectUnauthorized === 'string') {
      returnValue = ['true', 't', 'yes', 'y', 'on', '1'].includes(rejectUnauthorized.trim().toLowerCase());
    }

    return returnValue;
  }

  /**
   * Calls the callback unless the timer is cleared within socketConnectionTimeout. 0 disables it.
   */
  protected startConnectionTimeout (callback: () => void) {
    // setTimeout() turns delays above 2^31 - 1 ms into 1 ms.
    return this.socketConnectionTimeout > 0 ? setTimeout(callback, Math.min(this.socketConnectionTimeout, 2_147_483_647)) : undefined;
  }

  public abstract createConnection (configuration: ConnectionConfigurationType, callback: ConnectionCallbackType): void;

  public addRequest (request: http.ClientRequest, configuration: RequestOptions) {
    let requestUrl;

    // It is possible that addRequest was constructed for a proxied request already, e.g.
    // "request" package does this when it detects that a proxy should be used
    // https://github.com/request/request/blob/212570b6971a732b8dd9f3c73354bcdda158a737/request.js#L402
    // https://gist.github.com/gajus/e2074cd3b747864ffeaabbd530d30218
    if (request.path.startsWith('http://') || request.path.startsWith('https://')) {
      requestUrl = request.path;
    } else if (request.method === 'CONNECT') {
      requestUrl = 'https://' + request.path;
    } else {
      const host = configuration.hostname ?? configuration.host;

      // Node.js strips the brackets of a literal IPv6 address ("http://[::1]/"); the URL needs them back (RFC 3986, 3.2.2).
      const urlHost = host !== undefined && net.isIPv6(host) ? '[' + host + ']' : host;

      requestUrl = this.protocol + '//' + urlHost + (configuration.port === 80 || configuration.port === 443 ? '' : ':' + configuration.port) + request.path;
    }

    // If a request should go to a local socket, proxying it through an HTTP
    // server does not make sense as the information about the target socket
    // will be lost and the proxy won't be able to correctly handle the request.
    if (configuration.socketPath) {
      log.trace({
        destination: configuration.socketPath,
      }, 'not proxying request; destination is a socket');

      // @ts-expect-error seems like we are using wrong type for fallbackAgent.
      this.fallbackAgent.addRequest(request, configuration);

      return;
    }

    if (!this.isProxyConfigured()) {
      log.trace({
        destination: requestUrl,
      }, 'not proxying request; GLOBAL_AGENT.HTTP_PROXY is not configured');

      // @ts-expect-error seems like we are using wrong type for fallbackAgent.
      this.fallbackAgent.addRequest(request, configuration);

      return;
    }

    if (!this.mustUrlUseProxy(requestUrl)) {
      log.trace({
        destination: requestUrl,
      }, 'not proxying request; url matches GLOBAL_AGENT.NO_PROXY');

      // @ts-expect-error seems like we are using wrong type for fallbackAgent.
      this.fallbackAgent.addRequest(request, configuration);

      return;
    }

    const currentRequestId = requestId++;

    const proxy = this.getUrlProxy(requestUrl);

    if (this.protocol === 'http:') {
      request.path = requestUrl;

      if (proxy.authorization) {
        request.setHeader('proxy-authorization', 'Basic ' + Buffer.from(proxy.authorization).toString('base64'));
      }
    }

    log.trace({
      destination: requestUrl,
      proxy: 'http://' + proxy.hostname + ':' + proxy.port,
      requestId: currentRequestId,
    }, 'proxying request');

    request.on('error', (error: Error) => {
      log.error({
        error: serializeError(error),
      }, 'request error');
    });

    request.once('response', (response: http.IncomingMessage) => {
      log.trace({
        headers: response.headers,
        requestId: currentRequestId,
        statusCode: response.statusCode,
      }, 'proxying response');
    });

    request.shouldKeepAlive = false;

    const connectionConfiguration = {
      host: configuration.hostname ?? configuration.host ?? '',
      port: configuration.port ?? 80,
      proxy,
      tls: {},
    };

    // add optional tls options for https requests.
    // @see https://nodejs.org/docs/latest-v12.x/api/https.html#https_https_request_url_options_callback :
    // > The following additional options from tls.connect()
    // >   - https://nodejs.org/docs/latest-v12.x/api/tls.html#tls_tls_connect_options_callback -
    // > are also accepted:
    // >   ca, cert, ciphers, clientCertEngine, crl, dhparam, ecdhCurve, honorCipherOrder,
    // >   key, passphrase, pfx, rejectUnauthorized, secureOptions, secureProtocol, servername, sessionIdContext.
    //
    // Do not check `configuration.secureEndpoint`: it is an agent-base convention that Node.js never sets.
    if (this.protocol === 'https:') {
      // Determine servername - Node.js doesn't allow IP addresses as servername
      const host = configuration.servername ?? connectionConfiguration.host;
      const servername = net.isIP(host) ? undefined : host;

      connectionConfiguration.tls = {
        ca: configuration.ca ?? this.ca,
        cert: configuration.cert,
        ciphers: configuration.ciphers,
        clientCertEngine: configuration.clientCertEngine,
        crl: configuration.crl,
        dhparam: configuration.dhparam,
        ecdhCurve: configuration.ecdhCurve,
        honorCipherOrder: configuration.honorCipherOrder,
        key: configuration.key,
        passphrase: configuration.passphrase,
        pfx: configuration.pfx,
        rejectUnauthorized: configuration.rejectUnauthorized ?? this.getRejectUnauthorized(),
        secureOptions: configuration.secureOptions,
        secureProtocol: configuration.secureProtocol,
        servername,
        sessionIdContext: configuration.sessionIdContext,
      };
    }

    this.createConnection(connectionConfiguration, (error, socket) => {
      log.trace({
        target: connectionConfiguration,
      }, 'connecting');

      // @see https://github.com/nodejs/node/issues/5757#issuecomment-305969057
      if (socket) {
        // This is not socket.setTimeout(), because the request uses that one for its own timeout.
        const connectionTimeout = this.startConnectionTimeout(() => {
          socket.destroy();
        });

        socket.once('close', () => {
          clearTimeout(connectionTimeout);
        });

        socket.once('connect', () => {
          log.trace({
            target: connectionConfiguration,
          }, 'connected');

          clearTimeout(connectionTimeout);
        });

        socket.once('secureConnect', () => {
          log.trace({
            target: connectionConfiguration,
          }, 'connected (secure)');

          clearTimeout(connectionTimeout);
        });

        // Node.js expects the agent to apply the `timeout` option of the request to the socket.
        if (configuration.timeout) {
          socket.setTimeout(configuration.timeout);
        }
      }

      if (error) {
        request.emit('error', error);
      } else if (socket) {
        log.debug('created socket');

        socket.on('error', (socketError: Error) => {
          log.error({
            error: serializeError(socketError),
          }, 'socket error');
        });

        request.onSocket(socket);
      }
    });
  }
}

export default Agent;
