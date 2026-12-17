import assert from 'node:assert/strict';
import {describe, it, mock} from 'node:test';

import {serializeFinder} from '../lib/commands/finders.js';
import {FlutterDriver} from '../lib/driver.js';
import {connectSocket} from '../lib/vm/observatory.js';
import {FakeVmService, noopLog, tcpPort} from './server.js';

// Fork: in the FLUTTER context these standard commands are forwarded to the app's `requestData`
// handler, for Appium Inspector. An upstream refactor of the command routing would otherwise send
// them to BaseDriver without any build error.
function fakeDriver(message: unknown, context = 'FLUTTER') {
  const driver = new FlutterDriver({}, false);
  const sent: Record<string, unknown>[] = [];
  const proxied: unknown[][] = [];
  const native = {
    executeCommand: async (...args: unknown[]) => {
      proxied.push(args);
      return 'native';
    },
  };
  const send = async (command: Record<string, unknown>) => {
    sent.push(command);
    return {isError: false, response: {message}};
  };
  Object.assign(driver, {
    sessionId: 'test-session',
    _currentContext: context,
    _proxydriver: native,
    _platformSession: {native, unsupportedCommands: new Set(), label: 'Android', transport: {send, vm: null}},
  });
  return {driver, sent, proxied};
}

const requestData = (message: string) => [{command: 'request_data', message}];

describe('Appium Inspector commands in the FLUTTER context', () => {
  it('getPageSource returns the XML of the handler', async () => {
    const {driver, sent} = fakeDriver('<tree/>');
    assert.equal(await driver.executeCommand('getPageSource'), '<tree/>');
    assert.deepEqual(sent, requestData('getPageSource'));
  });

  it('getWindowRect returns the screen size at the origin', async () => {
    const {driver, sent} = fakeDriver('{"width":411,"height":914}');
    assert.deepEqual(await driver.executeCommand('getWindowRect'), {width: 411, height: 914, x: 0, y: 0});
    assert.deepEqual(sent, requestData('getScreenSize'));
  });

  it('performActions forwards the actions and returns the reply as is', async () => {
    const {driver, sent} = fakeDriver('{"foundBy":"byText"}');
    const actions = [{type: 'pointer', actions: [{type: 'checkExistence', foundBy: 'byText', value: 'a'}]}];
    assert.deepEqual(await driver.executeCommand('performActions', actions), {
      isError: false,
      response: {message: '{"foundBy":"byText"}'},
    });
    assert.deepEqual(sent, requestData(`performActions:${JSON.stringify(actions)}`));
  });

  it('findElement returns the value of the reply', async () => {
    const {driver, sent} = fakeDriver('{"value":{"ELEMENT":"inspector-1"}}');
    assert.deepEqual(await driver.executeCommand('findElement', 'id', 'inspector-1'), {ELEMENT: 'inspector-1'});
    assert.deepEqual(sent, requestData('findElement:id,inspector-1'));
  });

  it('click taps an element id of the handler', async () => {
    const {driver, sent} = fakeDriver('{}');
    await driver.executeCommand('click', 'inspector-1');
    assert.deepEqual(
      sent,
      requestData(`performActions:${JSON.stringify([{actions: [{type: 'tap', elementId: 'inspector-1'}]}])}`),
    );
  });

  it('click uses the flutter_driver tap for a serialized finder', async () => {
    const {driver, sent} = fakeDriver('{}');
    await driver.executeCommand('click', serializeFinder({finderType: 'ByText', text: 'a'}));
    assert.deepEqual(
      sent.map(({command}) => command),
      ['tap'],
    );
  });

  it('releaseActions is acknowledged without a request', async () => {
    const {driver, sent} = fakeDriver('{}');
    assert.equal(await driver.executeCommand('releaseActions'), null);
    assert.deepEqual(sent, []);
  });

  it('leaves the commands to the native driver in NATIVE_APP', async () => {
    const {driver, sent, proxied} = fakeDriver('{}', 'NATIVE_APP');
    for (const cmd of ['getPageSource', 'getWindowRect', 'performActions', 'findElement', 'click', 'releaseActions']) {
      assert.equal(await driver.executeCommand(cmd), 'native', cmd);
    }
    assert.equal(proxied.length, 6);
    assert.deepEqual(sent, []);
  });
});

it('reports an app without the flutter_driver extension, without connecting again', async () => {
  const server = new FakeVmService({host: '127.0.0.1', port: 0});
  await new Promise<void>((resolve) => server.on('listening', resolve));
  const connected = mock.fn();
  server.wss.on('connection', connected);
  server.register('getVM', () => ({isolates: [{id: 'isolates/1', name: 'main'}]}));
  server.register('getIsolate', () => ({extensionRPCs: []}));
  try {
    await assert.rejects(
      connectSocket.call({log: noopLog}, `ws://127.0.0.1:${tcpPort(server.wss)}/ws`, {}),
      /did not register the flutter_driver extension/,
    );
    assert.equal(connected.mock.callCount(), 1);
  } finally {
    for (const client of server.wss.clients) {
      client.terminate();
    }
    await server.close();
  }
});
