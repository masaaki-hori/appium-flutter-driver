import type {FlutterDriverHost} from '../driver-host.js';
import {execute} from './execute.js';
import {getTransport} from './flutter-driver.js';

/** Takes a screenshot of the app, as base64 PNG. */
export const getScreenshot = async function (this: FlutterDriverHost) {
  return await getTransport(this).screenshot();
};

// The three commands below make Appium Inspector (and any other W3C-standard client) usable in the
// FLUTTER context (fork change). They forward to the app-under-test's `requestData` handler (see
// `flutter:requestData` in ./execute.ts), which must be backed by a Dart-side handler such as
// https://github.com/baleen-studio/appium-handler that knows how to answer 'getScreenSize',
// 'getPageSource' and 'performActions:<json>'.

/** The size of the app's screen, in logical pixels. */
export const getWindowRect = async function (this: FlutterDriverHost) {
  const response = await requestData(this, 'getScreenSize');
  const {width, height} = JSON.parse(response.response.message);
  return {width, height, x: 0, y: 0};
};

/** The widget tree of the app as XML. */
export const getPageSource = async function (this: FlutterDriverHost): Promise<string> {
  const response = await requestData(this, 'getPageSource');
  return response.response.message;
};

/** Performs W3C actions, including the handler's own action types, on the widgets of the app. */
export const performActions = async function (this: FlutterDriverHost, actions: string | object): Promise<any> {
  const serializedActions = typeof actions === 'string' ? actions : JSON.stringify(actions);
  return await requestData(this, `performActions:${serializedActions}`);
};

/** Sends a message to the app's `requestData` handler and returns the reply as is. */
export async function requestData(driver: FlutterDriverHost, message: string): Promise<any> {
  return await execute.call(driver, `flutter:requestData`, [message]);
}
