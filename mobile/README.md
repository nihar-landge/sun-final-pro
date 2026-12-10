# Mobile — Citizen App (Flutter)

The phone/web app citizens use: email + password sign-in, vote on polls,
report city issues with GPS location and photos, upvote and comment, follow
resolutions in the inbox. Runs on Android, iOS and Chrome.

Push notifications are intentionally not part of the final architecture — the
notification surface is the in-app inbox plus report-status emails.

## Dependencies and why

| Package | Purpose |
|---|---|
| `flutter_bloc` | State management (one bloc per feature) |
| `equatable` | Value equality for bloc states/entities |
| `http` | REST calls (wrapped by `ApiClient`) |
| `flutter_secure_storage` | JWT persistence — Keychain/Keystore, survives restarts |
| `geolocator` | "Use my location" in the report wizard and the nearby map |
| `flutter_map` + `latlong2` | OpenStreetMap issue map and mini-map |
| `shared_preferences` | Theme and language preferences |
| `image_picker` | Attach photos to a report (camera or gallery) |
| `intl` / `flutter_localizations` | English / हिन्दी / मराठी UI |

## The architecture — Clean Architecture, one feature at a time

```
lib/
├── main.dart                    Entry point + manual dependency wiring
└── lib structure per feature:
    features/<name>/
    ├── domain/                  The CORE — pure Dart, no Flutter imports
    │   ├── entities/            Business objects (User, Poll, FeedbackItem)
    │   ├── repositories/        Abstract interfaces the outside world must fulfil
    │   └── usecases/            One class per user action (Login, CastVote, …)
    ├── data/                    IMPLEMENTS the domain interfaces
    │   ├── models/              JSON ⇄ entity mapping (fromJson/toJson)
    │   ├── datasources/         Actual HTTP calls (via core ApiClient)
    │   └── repositories/        <Name>RepositoryImpl: calls datasource,
    │                            converts exceptions → Failures
    └── presentation/            Widgets + state
        ├── bloc/                Events in → States out; calls usecases
        └── pages/               Screens (login, poll detail, report wizard, …)
```

**The dependency rule:** `presentation → domain ← data`. The domain layer
never imports Flutter or http; the UI never imports http. Swap the whole
data layer and the screens wouldn't notice.

### A concrete request: casting a vote

```
PollDetailPage (user taps Cast vote)
  → PollsBloc.add(VoteRequested(pollId, optionId))
    → CastVote usecase (domain)
      → PollRepository.vote (interface)
        → PollRepositoryImpl (data): HTTP POST via ApiClient,
           ServerException → ServerFailure
    ← PollsBloc emits VoteRecorded(poll, pollsList)
      → detail page animates result bars; list page shows VOTED chip
```

Errors never reach the UI as exceptions: the data layer throws typed
`exceptions` (network/server), repositories translate them into `Failure`
subclasses, blocs catch `Failure` and emit failure states the pages render.

## `core/` — the shared plumbing

| File | What it does |
|---|---|
| `constants/api_constants.dart` | Base URL of the gateway. Default `http://10.0.2.2:8080/api/v1` (Android emulator); override with `--dart-define=API_BASE_URL=…` |
| `network/api_client.dart` | All HTTP: attaches the stored Bearer token, unwraps the `ApiResponse` envelope, throws typed exceptions |
| `network/token_store.dart` | Reads/writes the single 24h JWT in secure storage |
| `errors/exceptions.dart` | Data-layer exceptions (Network/Server/Cache) |
| `errors/failures.dart` | Domain-layer failures (sealed) — what blocs catch |
| `themes/app_theme.dart` | Material 3 light/dark theme from one seed color |
| `l10n/` | gen_l10n ARBs (English / हिन्दी / मराठी) → generated `AppLocalizations`; language persisted by `LocaleCubit` |
| `utils/validators.dart` | Email, password and name validation for the auth form |

## Features

### auth
Login page with a register toggle (email + password). `AuthBloc` restores the
session on app start (`AuthSessionRequested` → stored token → `/auth/me`) and
handles logout (clears secure storage).

### polls
List page (status chips, VOTED chip, pull-to-refresh) and detail page
(option selection → vote → result bars). Open polls refresh results from the
REST results endpoint every 5 seconds — no WebSocket. Bloc states always carry
the latest list snapshot so voting or an error never blanks the list.

### feedback
List and detail pages (status, upvotes, progress timeline, comments, comment
composer), plus the report wizard: category → description → photos → location
(`geolocator` with manual lat/lng fallback) → similar-report check → submit.
The nearby-issues map uses OpenStreetMap tiles via `flutter_map`.

### alerts
In-app notification inbox with unread count and mark-read actions.

### profile
Theme mode, language (English / हिन्दी / मराठी) and an about page.

## Running

```bash
flutter pub get
flutter run                                        # picks a device
flutter run -d <deviceId> \
  --dart-define=API_BASE_URL=http://localhost:8080/api/v1
flutter analyze && flutter test                    # must both be green
```

Device networking cheat sheet:

| Target | API base URL |
|---|---|
| Android emulator | `http://10.0.2.2:8080/api/v1` (default) |
| Physical phone (USB) | run `adb reverse tcp:8080 tcp:8080`, then `localhost:8080` works |
| Physical phone (WiFi adb) | same `adb reverse` trick over the wireless connection |
| Chrome / iOS simulator | `http://localhost:8080/api/v1` |

## Tests

- `test/validators_test.dart` — email/password/name validation rules.
- `test/alerts_bloc_test.dart` — inbox error mapping to failure states.
- `test/nav_labels_test.dart` — navigation labels for all three locales.

## Adding a new feature (checklist)

1. `features/<name>/domain/` — entity + repository interface + usecases.
2. `features/<name>/data/` — model (JSON), remote data source (ApiClient
   calls), repository impl (exceptions → Failures).
3. `features/<name>/presentation/` — bloc (events/states/handlers) + pages.
4. Provide the bloc in `main.dart`; add navigation from `home_shell.dart`.
5. `flutter analyze && flutter test` must stay green.
