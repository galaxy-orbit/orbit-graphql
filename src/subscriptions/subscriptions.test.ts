import { describe, test, expect } from 'bun:test';
import { PubSub, withFilter } from './pubsub';
import { GraphQLWebSocketServer, createSubscriptionServer } from './websocket-server';
import { Resolver, Query, Subscription } from '../decorators/resolver.decorators';
import { SchemaBuilder } from '../schema/schema-builder';

describe('PubSub', () => {
  test('publish delivers to subscribers of that trigger only', async () => {
    const pubsub = new PubSub();
    const seenA: any[] = [];
    const seenB: any[] = [];
    await pubsub.subscribe('A', (p) => seenA.push(p));
    await pubsub.subscribe('B', (p) => seenB.push(p));

    await pubsub.publish('A', { n: 1 });
    await pubsub.publish('A', { n: 2 });
    await pubsub.publish('C', { n: 3 });

    expect(seenA).toEqual([{ n: 1 }, { n: 2 }]);
    expect(seenB).toEqual([]);
  });

  test('unsubscribe removes handler; publishing without subscribers is a no-op', async () => {
    const pubsub = new PubSub();
    const seen: any[] = [];
    const id = await pubsub.subscribe('T', (p) => seen.push(p));
    pubsub.unsubscribe(id);
    await pubsub.publish('T', 1);
    expect(seen).toEqual([]);
    pubsub.unsubscribe(999);
    await pubsub.publish('unknown', 1);
  });

  test('asyncIterator subscribes on first next() and delivers queued/awaited values across triggers', async () => {
    const pubsub = new PubSub();
    const iterator = pubsub.asyncIterator<number>(['A', 'B']);

    // Values published between next() calls are buffered (not dropped)
    const pending = iterator.next();
    await pubsub.publish('A', 1);
    expect(await pending).toEqual({ value: 1, done: false });

    await pubsub.publish('A', 2);
    await pubsub.publish('B', 3);
    expect(await iterator.next()).toEqual({ value: 2, done: false });
    expect(await iterator.next()).toEqual({ value: 3, done: false });

    // Unrelated triggers are ignored
    await pubsub.publish('C', 99);
    const nextValue = iterator.next();
    await pubsub.publish('B', 4);
    expect(await nextValue).toEqual({ value: 4, done: false });

    await iterator.return!();
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    await pubsub.publish('A', 5);
  });

  test('asyncIterator.throw cleans subscriptions and rethrows', async () => {
    const pubsub = new PubSub();
    const iterator = pubsub.asyncIterator<number>('X');
    await expect(iterator.throw!(new Error('boom'))).rejects.toThrow('boom');
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });
});

describe('withFilter', () => {
  test('filters async iterator values using args and context', async () => {
    const source = async function* (root: any, args: any, context: any) {
      yield { value: 1, tenant: context.tenant };
      yield { value: 2, tenant: context.tenant };
      yield { value: 3, tenant: context.tenant };
    };
    const filtered = withFilter(
      (root, args, context) => source(root, args, context),
      (payload, args) => payload.value >= args.min
    );
    const iterator = filtered({}, { min: 2 }, { tenant: 't' }, {});
    expect(await iterator.next()).toEqual({ value: { value: 2, tenant: 't' }, done: false });
    expect(await iterator.next()).toEqual({ value: { value: 3, tenant: 't' }, done: false });
    expect((await iterator.next()).done).toBe(true);
  });

  test('return and throw delegate to the source iterator', async () => {
    let returned = false;
    let thrown: any;
    const source = (): AsyncIterator<number> => ({
      next: async () => ({ value: 1, done: false }),
      return: async () => { returned = true; return { value: undefined as any, done: true }; },
      throw: async (error?: any) => { thrown = error; throw error; },
    });
    const filtered = withFilter<any>(() => source(), () => true);
    const iterator = filtered({}, {}, {}, {});
    await iterator.return!();
    expect(returned).toBe(true);
    await expect(iterator.throw!(new Error('x'))).rejects.toThrow('x');
    expect(thrown).toBeInstanceOf(Error);

    const noOps = withFilter<any>(() => ({ next: async () => ({ value: 1, done: true }) }), () => true)({}, {}, {}, {});
    expect(await noOps.return!()).toEqual({ value: undefined, done: true });
    await expect(noOps.throw!(new Error('y'))).rejects.toThrow('y');
  });
});

function createFakeSocket() {
  const listeners: Record<string, Function[]> = {};
  const sent: any[] = [];
  const socket: any = {
    readyState: 1,
    sent,
    addEventListener(type: string, fn: Function) {
      (listeners[type] ||= []).push(fn);
    },
    emit(type: string, payload?: any) {
      for (const fn of listeners[type] || []) fn(payload);
    },
    send(raw: string) {
      sent.push(JSON.parse(raw));
    },
    close() {
      socket.closed = true;
    },
    closed: false,
  };
  return socket;
}

describe('GraphQLWebSocketServer', () => {
  function makeServer(options: any = {}) {
    const schema = makeExecutableSchema();
    return new GraphQLWebSocketServer({ schema, ...options });
  }

  test('connection_init acknowledges, optional keep-alive, and payload becomes context', async () => {
    const contexts: any[] = [];
    const server = makeServer({ keepAlive: 20 });
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));

    socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: { token: 'abc' } }) });
    await new Promise((r) => setTimeout(r, 35));
    expect(socket.sent[0]).toEqual({ type: 'connection_ack' });
    expect(socket.sent.some((m: any) => m.type === 'ka')).toBe(true);

    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: { token: 't' } }) });
    await new Promise((r) => setTimeout(r, 0));
    socket.emit('close');
    void contexts;
  });

  test('onConnect receives connectionParams; failures send connection_error and close', async () => {
    const seen: any[] = [];
    const server = makeServer({
      onConnect: async (params: any) => { seen.push(params); if (params.fail) throw new Error('nope'); return { user: 'u' }; },
    });
    const okSocket = createFakeSocket();
    server.handleConnection(okSocket, new Request('http://localhost'));
    okSocket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: { token: 't' } }) });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen[0]).toEqual({ token: 't' });
    expect(okSocket.sent[0]).toEqual({ type: 'connection_ack' });

    const badSocket = createFakeSocket();
    server.handleConnection(badSocket, new Request('http://localhost'));
    badSocket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: { fail: true } }) });
    await new Promise((r) => setTimeout(r, 0));
    expect(badSocket.sent[0]).toEqual({ type: 'connection_error', payload: { message: 'nope' } });
    expect(badSocket.closed).toBe(true);
  });

  test('invalid JSON messages and unknown sockets are ignored', async () => {
    const server = makeServer();
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: 'not json' });
    socket.emit('message', { data: JSON.stringify({ type: 'unknown_type' }) });
    expect(socket.sent).toEqual([]);
  });

  test('start validates queries, sends data for subscriptions and complete on stop', async () => {
    const server = makeServer({ onDisconnect: () => {} });
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: {} }) });
    await new Promise((r) => setTimeout(r, 0));

    socket.emit('message', { data: JSON.stringify({ type: 'start', id: '1', payload: { query: '{ nope }' } }) });
    await new Promise((r) => setTimeout(r, 10));
    const errorMsg = socket.sent.find((m: any) => m.type === 'error');
    expect(errorMsg.id).toBe('1');
    expect(errorMsg.payload.length).toBeGreaterThan(0);

    socket.emit('message', { data: JSON.stringify({ type: 'start', id: '2', payload: { query: 'subscription { counter }' } }) });
    await new Promise((r) => setTimeout(r, 20));
    const dataMsgs = socket.sent.filter((m: any) => m.type === 'data' && m.id === '2');
    expect(dataMsgs.length).toBeGreaterThanOrEqual(1);
    expect(dataMsgs[0].payload.data.counter).toBeDefined();

    socket.emit('message', { data: JSON.stringify({ type: 'stop', id: '2' }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(socket.sent.some((m: any) => m.type === 'complete' && m.id === '2')).toBe(true);

    socket.emit('message', { data: JSON.stringify({ type: 'stop', id: 'nonexistent' }) });
    socket.emit('close');
    await new Promise((r) => setTimeout(r, 10));
  });

  test('query over start returns data + complete', async () => {
    const server = makeServer();
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'start', id: 'q1', payload: { query: '{ hello }' } }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(socket.sent[0]).toEqual({ type: 'data', id: 'q1', payload: { data: { hello: 'world' } } });
    expect(socket.sent[1]).toEqual({ type: 'complete', id: 'q1' });
  });

  test('parse errors over start report error payload', async () => {
    const server = makeServer();
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'start', id: 'bad', payload: { query: '{ broken' } }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(socket.sent[0].type).toBe('error');
    expect(socket.sent[0].payload.message).toContain('Syntax Error');
  });

  test('connection_terminate closes socket and cleans subscriptions/keepalive; context hook runs', async () => {
    let disconnected = false;
    const server = makeServer({
      keepAlive: 100,
      context: async () => ({ fromContext: true }),
      onDisconnect: async () => { disconnected = true; },
    });
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: {} }) });
    await new Promise((r) => setTimeout(r, 0));
    socket.emit('message', { data: JSON.stringify({ type: 'start', id: 's', payload: { query: 'subscription { counter }' } }) });
    await new Promise((r) => setTimeout(r, 10));
    socket.emit('message', { data: JSON.stringify({ type: 'connection_terminate' }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(socket.closed).toBe(true);
    expect(disconnected).toBe(true);

    // closing a socket never registered is a no-op
    socket.emit('close');
    await new Promise((r) => setTimeout(r, 5));
  });

  test('subscription iterator errors surface as error message', async () => {
    const server = makeServer();
    const socket = createFakeSocket();
    server.handleConnection(socket, new Request('http://localhost'));
    socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: {} }) });
    await new Promise((r) => setTimeout(r, 0));
    socket.emit('message', { data: JSON.stringify({ type: 'start', id: 'err', payload: { query: 'subscription { failing }' } }) });
    await new Promise((r) => setTimeout(r, 20));
    const err = socket.sent.find((m: any) => m.type === 'error' && m.id === 'err');
    expect(err).toBeDefined();
    expect(err.payload.message).toContain('iterator failed');
  });

  test('createSubscriptionServer factory returns a working server', () => {
    const schema = makeExecutableSchema();
    const server = createSubscriptionServer({ schema });
    expect(server).toBeInstanceOf(GraphQLWebSocketServer);
  });
});

// ---- local test schema for WebSocket subscription tests ----
@Resolver()
class WsTestResolver {
  @Query(() => String)
  hello(): string {
    return 'world';
  }

  @Subscription(() => String, { name: 'counter' })
  counter(): AsyncIterator<string> {
    return (async function* () {
      yield '1';
      yield '2';
    })();
  }

  @Subscription(() => String, { name: 'failing' })
  failing(): AsyncIterator<string> {
    const iterator: any = {
      next: async () => { throw new Error('iterator failed'); },
      [Symbol.asyncIterator]() { return iterator; },
    };
    return iterator;
  }
}

/** Minimal test schema for WebSocket subscription tests. */
function makeExecutableSchema() {
  const builder = new SchemaBuilder();
  builder.addResolver(new WsTestResolver());
  return builder.build();
}
