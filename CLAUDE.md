# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository overview

This is the **appium-flutter-driver** monorepo: an Appium driver that automates Flutter apps by
speaking the Dart VM Service Protocol (`ext.flutter.driver` extension), the same protocol used by
Flutter's own `flutter_driver` package. It is not a single package — it's split into independently
versioned/published sub-projects:

- `driver/` — the actual Appium driver (TypeScript/Node.js, npm package `appium-flutter-driver`).
  This is where almost all engineering work happens.
- `finder/` — client-side "finder" helper libraries in multiple languages (nodejs, python, ruby,
  kotlin, dotnet) that build the JSON payloads (`byValueKey`, `byText`, etc.) sent to the driver.
  Each has its own package manifest/build and is published separately.
- `example/` — sample Flutter app-under-test plus example client scripts in several languages
  (nodejs, python) used for manual and CI end-to-end testing.

Only `driver/**` and `finder/**` changes trigger their respective CI workflows (see path filters in
`.github/workflows/`).

## Common commands

All driver commands are run from the `driver/` directory (it has its own `package.json`; there is
no root package.json).

```
cd driver
npm install
npm run build          # tsc -b, compiles TS to build/
npm run dev             # build --watch
npm run lint             # oxlint
npm run lint:fix
npm run format           # oxfmt
npm run format:check     # used in CI
npm run arch:check       # component boundaries (driver/AGENTS.md), used in CI
npm test                 # build + node:test on the compiled tests (build/test/*.test.js)
npm run clean            # tsc -b --clean
```

Before committing, run `npm test && npm run lint && npm run format:check && npm run arch:check` — the same checks as
`nodejs.yml`. `npm test` alone does not catch formatting (oxfmt joins parameter lists that fit on
one line).

Unit tests (`test/*.test.ts`, compiled to `build/test`) cover command routing and reconnects. After files
move or are removed, delete `build/` first: stale compiled tests there would still run. Correctness is
mostly verified by:
- CI type-check/lint/format (`nodejs.yml`)
- End-to-end functional runs against a real emulator/simulator + a real Flutter app-under-test
  (`driver-function.yml`), driven by `example/nodejs/`.

To install a local build into a local Appium server for manual testing:

```
appium driver install --source=local driver
appium driver doctor flutter        # validate environment (Android + iOS)
SKIP_ANDROID=1 appium driver doctor flutter   # skip Android checks
SKIP_IOS=1 appium driver doctor flutter       # skip iOS checks
```

### Finder sub-packages

Each finder implementation manages its own toolchain independently:
- `finder/nodejs`: `npm run compile` (tsc), `npm test` (mocha), `npm run lint` (tslint)
- `finder/python`: standard `setup.py`, linted with pylint (`.pylintrc`)
- `finder/kotlin`: Gradle project (`./gradlew`), published via JitPack (`jitpack.yml` builds this)
- `finder/dotnet`: `DotNetAppiumFlutterFinder.sln`

## Architecture (driver/)

The driver extends Appium's `BaseDriver` and internally **wraps and proxies to another full Appium
driver** (`appium-uiautomator2-driver` on Android, `appium-xcuitest-driver` on iOS) rather than
reimplementing native automation itself.

- `lib/driver.ts` — `FlutterDriver` class, the entry point (`mainClass` in `driver/package.json`'s
  `appium` config). Holds `this._proxydriver` (the wrapped UIA2/XCUITest driver instance) and
  `this._platformSession` (platform specifics, and the `transport` to the Dart VM Service). Overrides
  `createSession`/`deleteSession`/`executeCommand`/`proxyCommand`/`getProxyAvoidList` etc. to decide,
  per-command, whether to handle it directly (Flutter context) or forward it to `_proxydriver`
  (native/webview context).

- **Three contexts** (`lib/commands/context.ts`), switched via the standard Appium
  `setContext`/`getContexts` W3C commands:
  - `FLUTTER` — commands go straight to the Dart VM over the observatory/VM-service WebSocket.
    Native page source is unavailable in this context (use `getRenderTree` instead).
  - `NATIVE_APP` — proxied through to UIA2 (Android) or XCUITest (iOS), same as a plain
    Appium session.
  - `WEBVIEW_XXXX` — proxied to UIA2/XCUITest's webview handling (chromedriver on Android, XCUITest
    on iOS). `driverShouldDoProxyCmd()` and `getProxyAvoidList()` decide which requests must NOT be
    proxied even in webview context (context/appium/orientation/log endpoints — see
    `WEBVIEW_NO_PROXY` in `driver.ts`).

- **Session bootstrapping** (`lib/sessions/session.ts`, `lib/platforms/`): `createSession` finds the
  `Platform` for the capabilities and starts it. `AndroidPlatform`/`IosPlatform` create the native
  driver, launch/attach the app and connect to the Dart VM. `reConnectFlutterDriver` re-establishes
  that connection after the app-under-test's process changes (e.g. after `activateApp` or
  `mobile:startActivity`) — required because a new process means a new VM Service endpoint.

- **Talking to the Dart VM** (`lib/transport.ts`, `lib/vm/`): commands use a `FlutterTransport`;
  `VmTransport` sends them through `IsolateSocket` (JSON-RPC on `ws`). The requests match the
  `flutter_driver` wire protocol (`get_health`, `get_render_tree`, `tap`, `waitFor`, etc.).

- **Command dispatch** (`lib/commands/execute.ts`): all `flutter:*` / `mobile:*` execute-script
  commands are routed here through a `commandHandlers` map keyed by command name (stripped of the
  `flutter:` prefix via `flutterCommandRegex`). Widget-scoped commands (`getText`, `tap`, `scroll*`,
  `waitFor*`, `getBottomLeft`, etc.) take a Flutter finder payload and forward it to the Dart VM;
  session-scoped commands (`checkHealth`, `getVMInfo`, `setIsolateId`, etc.) operate on the whole
  connection. Related widget-command groups live in `lib/commands/execute/scroll.ts` and
  `lib/commands/execute/wait.ts`; visibility assertions (`assertVisible`, `assertNotVisible`,
  `assertTappable`) live in `lib/commands/assertions.ts`.

- **Command extensions**: `dragAndDropWithCommandExtension` and `getTextWithCommandExtension` are
  Dart-side `CommandExtension`s (not built into `flutter_driver` itself). Sample Dart implementations
  the app-under-test must copy into its own `lib/` folder live in `example/dart/`
  (`drag_commands.dart`, `get_text_command.dart`) and must be registered in the app's
  `enableFlutterDriverExtension(commands: [...])` call.

- `lib/doctor/` — implements the `appium driver doctor flutter` checks (declared via
  `appium.doctor.checks` in `driver/package.json`).
- `lib/desired-caps.ts` — capability schema/constraints (`retryBackoffTime`, `maxRetryCount`,
  `observatoryWsUri`, `isolateId`, `skipPortForward`, `remoteAdbHost`, `adbPort`,
  `forwardingPort`, `dartVmServicePort`, etc. — see README "Capabilities" section for the
  authoritative description of each).

## Key constraints to keep in mind

- The app-under-test must be built in `debug` or `profile` mode and depend on `flutter_driver`
  (release-mode/production apps can't be driven this way).
- In upstream, the `FLUTTER` context has no page source support (`getRenderTree` is the substitute)
  and doesn't work with Appium Inspector. **In this fork it does**, but only when the app-under-test
  embeds the `appium_handler` package — see "Fork customizations" below.
- Any change that affects app process/VM-service reattachment (`activateApp`, `installApp`,
  `flutter:launchApp`, `mobile:activateApp`) must go through `reConnectFlutterDriver` — don't bypass
  it or the socket will point at a stale Dart VM Service instance. Commands that launch the app
  wrap the launch in `reconnectAfterAppLaunch` (`lib/sessions/app-launch.ts`, upstream #945/#947):
  it resets the log monitor *before* the launch, because the new URL can be logged before the
  launch returns (on iOS, WDA's launch waits for the app to idle). Clearing it *after* the launch
  made `activateApp` on a real iPhone wait for a line that had already arrived and fail with "No
  observatory URL". The fork had its own fix for this (`launchAndReConnectFlutterDriver`), dropped
  in favor of upstream's when merging; `test/mobile-launch-app.test.ts` covers it.
- iOS opens the device port through `deviceTools.connectPort` (`lib/platforms/ios-device.ts`,
  `appium-ios-remotexpc`), which prefers the USB entry of a device that is also listed over Wi-Fi. The
  fork's own `connectDevicePort` did that for `appium-ios-device` and was dropped with upstream 6.x; the
  fork only logs why a connection to the device port failed (`lib/platforms/ios.ts`).
- Isolate selection is upstream's `selectFlutterDriverIsolate` (#946, any isolate with
  `ext.flutter.driver`). The fork's older "main-named isolates" loop (`1955b2a`) was removed when
  merging; the fork keeps only its connection retry and the detailed "extension not found" error
  in `lib/vm/observatory.ts`. Since upstream 4.6.0 (#977) the connection is upstream's `ConnectionAttempt`;
  the fork wraps it in `connectSocket`'s retry loop (5 attempts, kept within `setupTimeoutMs` when
  given, no retry when the extension is missing) and passes the missing-extension reason through
  `ConnectionAttempt`'s `finish`.
- Since upstream 5.0.0 the peer dependency is `appium ^4.0.0` (Node `^22.22.2 || ^24.15.0 || >=26.0.0`).
  Moving between Appium majors needs `node_modules` deleted before `npm install` (ERESOLVE otherwise)
  and the driver registered again (`appium driver uninstall flutter`, then `install --source=local`):
  Appium caches the version and its peer dependency. The fork's Appium 3 version ends at 4.7.0
  (`20654a2`).

## Fork customizations (Appium Inspector support)

This is a fork (origin `masaaki-hori/appium-flutter-driver`, upstream `appium/appium-flutter-driver`)
that makes Appium Inspector and other W3C-standard clients usable in the `FLUTTER` context. It works
together with the customized `appium-inspector` and the app-side `appium-handler` package. The
cross-repo protocol contract is defined in the appium-handler repo's `CLAUDE.md` ("Protocol
contract"); the reasons behind it are in appium-handler's `docs/design-notes.md`.

In the `FLUTTER` context, these standard commands are forwarded to the app-under-test through
`flutter:requestData` (handled by `appium_handler.dart`'s `appiumHandler(String? cmd)` switch):

| W3C command | Where | Sent as |
|---|---|---|
| `getWindowRect` | `lib/commands/screen.ts` | `getScreenSize` |
| `getPageSource` | `lib/commands/screen.ts` | `getPageSource` (XML built from the widget tree) |
| `performActions` | `lib/commands/screen.ts`, `executeCommand` in `lib/driver.ts` | `performActions:<json>` |
| `findElement` | `executeCommand` in `lib/driver.ts` | `findElement:<args>` |
| `click` | `executeCommand` in `lib/driver.ts` | `performActions` with `{type: 'tap', elementId}` — unless `isFlutterFinderElementId()` says the id is a serialized Flutter finder, in which case it goes through the standard flutter_driver `tap` so apps without `appium_handler` keep working |
| `releaseActions` | `executeCommand` in `lib/driver.ts` | not forwarded; acknowledged with `null` (nothing to release) |

- These commands fail (or return garbage) if the app doesn't register the handler via
  `enableFlutterDriverExtension(handler: AppiumHandler().appiumHandler)`.
- The `performActions` payload, including the fork-specific action types (`tap`, `tapDirect`,
  `checkExistence`, `enterText`, `checkText`, `elementId`), is passed through as-is — the driver
  doesn't validate it, so changes to action types only need the Inspector and handler sides, but
  must be made in both.
- Code comments here point to `https://github.com/baleen-studio/appium-handler`; the handler
  actually used in this project is `masaaki-hori/appium-handler`.
- When merging upstream, re-check that `executeCommand`'s `FLUTTER_CONTEXT_NAME` branches above
  are still reached (an upstream refactor of command routing would silently send these commands to
  `BaseDriver` and break Inspector without any build error). `test/inspector-commands.test.ts` covers
  them. The commands are listed in `lib/commands/index.ts`, which assigns them to the prototype.
