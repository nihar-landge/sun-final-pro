# Testing the backend manually — Swagger and Postman

This guide is for testing the backend **by hand**, with no scripts. It covers:

1. What Swagger can and cannot do in this project, with click-by-click steps.
2. A complete Postman walkthrough: login, copy the token, paste it, and run every main flow.

The Flutter app and the React admin panel are not needed.

Before you start, all services must be running. Quick check: open `http://localhost:8080/actuator/health` in a browser; you should see `{"status":"UP"}`.

---

## The one rule that matters

Every business request goes through the **API gateway on port 8080**, with this header:

```
Authorization: Bearer <access token>
```

The gateway checks the token and adds trusted identity headers before forwarding to a service. Services on 8081–8084 do **not** check tokens themselves.

That is why:

- Postman must send requests to `http://localhost:8080/...`, not directly to 8082/8083/8084.
- Swagger on 8082/8083/8084 can show public data, but protected actions fail there with `401` or `403`.

---

## Part 1 — Swagger, click by click

Swagger is a web page generated from the code. Each service has its own copy.

| Service | Swagger address |
|---|---|
| auth-service | http://localhost:8081/swagger-ui/index.html |
| poll-service | http://localhost:8082/swagger-ui/index.html |
| feedback-service | http://localhost:8083/swagger-ui/index.html |
| notification-service | http://localhost:8084/swagger-ui/index.html |

### 1.1 Register a citizen

1. Open `http://localhost:8081/swagger-ui/index.html`.
2. Find the section labelled **Authentication**.
3. Click the row **POST /api/v1/auth/register**. It expands.
4. Click the **Try it out** button on the right.
5. The **Request body** box becomes editable. Replace its contents with:

```json
{
  "name": "Manual Tester",
  "email": "manual1@example.com",
  "password": "Manual@12345"
}
```

6. Click the blue **Execute** button.
7. Scroll down to **Server response**. You should see **Code 201** and a response body with `"success": true`.
8. If you see **Code 409**, that email already exists. Change the email (for example `manual2@example.com`) and execute again.

### 1.2 Log in as admin and copy the token

1. Still on the auth Swagger page, click the row **POST /api/v1/auth/login**.
2. Click **Try it out**.
3. Replace the request body with:

```json
{
  "email": "admin@civicpulse.in",
  "password": "Admin@123"
}
```

4. Click **Execute**.
5. In **Server response** you should see **Code 200**.
6. In the response body, find `data.accessToken`. It is a long string starting with `eyJ...`.
7. Select **only** that long string (without the surrounding double quotes), copy it, and paste it into Notepad. This is your **admin token**.

### 1.3 Log in as the citizen and copy that token

1. In the same **POST /api/v1/auth/login** row, click **Try it out** again.
2. Replace the body with the citizen email and password you registered:

```json
{
  "email": "manual1@example.com",
  "password": "Manual@12345"
}
```

3. Click **Execute**.
4. Copy `data.accessToken` again and keep it in Notepad as the **citizen token**.

### 1.4 There is no "Authorize" button in this project

You may have used Swagger before and looked for a padlock or **Authorize** button. This project does not show one, because no OpenAPI security scheme is declared.

As a result, Swagger **cannot** attach the token to a request. Protected calls made from Swagger return `401` (not authenticated) or `403` (not allowed). That is expected, not a failure of your token.

Swagger is still useful for:

- registering and logging in (to obtain tokens),
- reading the exact request and response shapes,
- calling **public** endpoints.

### 1.5 Public requests you can run in Swagger

Open `http://localhost:8083/swagger-ui/index.html` (feedback service):

1. Click **GET /api/v1/feedback/community-stats**.
2. Click **Try it out**.
3. Click **Execute**. You should see **Code 200** with totals.

Then:

1. Click **GET /api/v1/feedback/near-me**.
2. Click **Try it out**.
3. Fill `lat` = `18.5204`, `lng` = `73.8567`, `radiusKm` = `5`.
4. Click **Execute**. You should see **Code 200** and a list (possibly empty).

Open `http://localhost:8082/swagger-ui/index.html` (poll service):

1. Click **GET /api/v1/polls**.
2. Click **Try it out**.
3. Click **Execute**. You should see **Code 200** and a list of polls.

Do not try submit, vote, upvote, status changes, or inbox endpoints in Swagger: they need the gateway headers, so they return `401`/`403`. Use Postman for those.

---

## Part 2 — Postman, complete manual walkthrough

Postman is a free desktop app. You will create a few saved requests and pass tokens manually. No scripts.

### 2.0 Setup

1. Open Postman.
2. Click **Collections** in the left sidebar, then **+** and name the collection `CivicPulse Manual`.
3. Every request you create below: choose the method, paste the URL, fill the **Body**, then click **Save** (Ctrl+S) and pick the `CivicPulse Manual` collection.

Keep Notepad open. You will copy three things during the walkthrough:

- admin token,
- citizen token,
- poll id and report id.

### 2.1 Admin login (request 1)

1. Click **+** for a new request.
2. Change the method from `GET` to `POST`.
3. URL: `http://localhost:8080/api/v1/auth/login`
4. Open the **Body** tab, choose **raw**, and choose **JSON** from the dropdown on the right.
5. Paste:

```json
{
  "email": "admin@civicpulse.in",
  "password": "Admin@123"
}
```

6. Click **Send**.
7. At the bottom, the status should be **200 OK**. In the response, click **Pretty**, expand `data`, select the `accessToken` value (long `eyJ...` text, without quotes) and copy it to Notepad as **admin token**.
8. Save the request as `01 Admin login`.

### 2.2 Register a citizen (request 2)

1. New request: method `POST`.
2. URL: `http://localhost:8080/api/v1/auth/register`
3. **Body** → **raw** → **JSON**:

```json
{
  "name": "Manual Tester",
  "email": "manual1@example.com",
  "password": "Manual@12345"
}
```

4. Click **Send**. Expect **201 Created**.
5. If you get **409 Conflict**, that email is already used. Change it to `manual2@example.com` and send again. Remember the email you used.
6. Save as `02 Register citizen`.

### 2.3 Citizen login (request 3)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/auth/login`
3. Body JSON:

```json
{
  "email": "manual1@example.com",
  "password": "Manual@12345"
}
```

4. **Send**. Expect 200.
5. Copy `data.accessToken` to Notepad as **citizen token**.
6. Save as `03 Citizen login`.

### 2.4 Create a poll as admin (request 4)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/polls`
3. Open the **Authorization** tab:
   - Type: **Bearer Token**
   - Token: paste the **admin token** (paste only the token; Postman adds the word `Bearer` automatically).
4. **Body** → **raw** → **JSON**:

```json
{
  "title": "Manual test poll",
  "description": "Created from Postman",
  "startTime": "2026-12-10T10:00:00",
  "endTime": "2027-12-10T10:00:00",
  "isAnonymous": true,
  "options": ["Yes", "No"]
}
```

5. **Send**. Expect **201 Created**.
6. In the response, copy two numbers to Notepad:
   - `data.id` → the **poll id**,
   - `data.results[0].optionId` → the **option id**.
7. Save as `04 Create poll`.

### 2.5 Vote as citizen (request 5)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/polls/<poll id>/vote` — replace `<poll id>` with the number from the previous step. Example: `.../polls/7/vote`.
3. **Authorization** → Bearer Token → paste the **citizen token**.
4. Body JSON:

```json
{
  "optionId": <option id>
}
```

For example `"optionId": 13` (no angle brackets, no quotes around the number).
5. **Send**. Expect **200 OK** and `"hasVoted": true`.
6. Save as `05 Vote`.

### 2.6 Try to vote twice (request 6)

1. With the `05 Vote` request open, just click **Send** again.
2. Expect **409 Conflict**. This proves the one-person-one-vote rule.

### 2.7 Submit a report as citizen (request 7)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/feedback`
3. **Authorization** → Bearer → **citizen token**.
4. Body JSON:

```json
{
  "title": "Streetlight broken near the park",
  "description": "It has been dark for three nights.",
  "category": "ROADS",
  "latitude": 18.5204,
  "longitude": 73.8567
}
```

5. **Send**. Expect **201 Created** and `"status": "OPEN"`.
6. Copy `data.id` to Notepad as the **report id**.
7. Save as `07 Submit report`.

### 2.8 Upvote the report (request 8)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/feedback/<report id>/upvote`
3. **Authorization** → Bearer → **admin token** (the admin can upvote too).
4. No body needed.
5. **Send**. Expect **200 OK**.
6. Click **Send** again. Expect **409 Conflict** (already upvoted).
7. Save as `08 Upvote`.

### 2.9 Change the status as admin (request 9)

1. New request: change the method to **PATCH**.
2. URL: `http://localhost:8080/api/v1/feedback/<report id>`
3. **Authorization** → Bearer → **admin token**.
4. Body JSON:

```json
{
  "newStatus": "IN_PROGRESS"
}
```

5. **Send**. Expect **200 OK** and `"status": "IN_PROGRESS"`.
6. Save as `09 Change status`.

At this point the notification service has created an inbox row and called the email service. You can see it in the next request.

### 2.10 An illegal transition (request 10)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/feedback/<report id>/status`
3. **Authorization** → Bearer → **admin token**.
4. Body JSON:

```json
{
  "newStatus": "IN_PROGRESS"
}
```

5. **Send**. Expect **409 Conflict**, because a report already IN_PROGRESS cannot move to IN_PROGRESS.
6. Save as `10 Illegal transition`.

### 2.11 Read the citizen inbox (request 11)

1. New request: `GET`.
2. URL: `http://localhost:8080/api/v1/notifications/inbox`
3. **Authorization** → Bearer → **citizen token**.
4. **Send**. Expect **200 OK** and a `data` array with a row of type `REPORT_STATUS`, title "Report update: ..." and `refId` equal to the report id.
5. Save as `11 Citizen inbox`.

### 2.12 Prove the role guard (request 12)

1. New request: `GET`.
2. URL: `http://localhost:8080/api/v1/auth/admin/users`
3. **Authorization** → Bearer → **citizen token**.
4. **Send**. Expect **403 Forbidden**.
5. Change the token in the same Authorization tab to the **admin token**.
6. **Send** again. Expect **200 OK** with a page of users.
7. Save as `12 User admin`.

### 2.13 Prove the token is required (request 13)

1. New request: `GET`.
2. URL: `http://localhost:8080/api/v1/feedback/mine`
3. **Do not** add an Authorization header.
4. **Send**. Expect **401 Unauthorized**.
5. Now paste the **citizen token** as Bearer and **Send** again. Expect **200 OK** with your reports.
6. Save as `13 Token required`.

### 2.14 Optional: upload a photo (request 14)

1. New request: `POST`.
2. URL: `http://localhost:8080/api/v1/feedback/<report id>/photos`
3. **Authorization** → Bearer → **admin token**.
4. Open the **Body** tab and choose **form-data**.
5. In the first row:
   - Key: `file`
   - Hover the key cell, change the type dropdown from **Text** to **File**.
   - In the value cell, click **Select Files** and choose a JPG/PNG smaller than 5 MB.
6. **Send**. Expect **201 Created**.
7. Call `GET /api/v1/feedback/<report id>` with the citizen token (or reuse a detail request) and copy `data.images[0]`, for example `/uploads/feedback/12/abc.png`.
8. Open `http://localhost:8080` + that value in a browser to see the photo.

### 2.15 Where the token goes, in one line

In Postman: open the request → **Authorization** tab → Type **Bearer Token** → paste the token → **Send**. Postman writes the `Authorization: Bearer ...` header for you. Admin requests use the admin token; citizen requests use the citizen token.

---

## Demo accounts

| Role | Email | Password |
|---|---|---|
| Admin | `admin@civicpulse.in` | `Admin@123` |
| Citizen | register your own | 8–72 characters |

---

## Reading a response

Every answer has the same envelope:

```json
{
  "success": true,
  "data": { },
  "message": "optional note",
  "timestamp": "2026-12-10T10:15:30Z"
}
```

| Status | Meaning | Typical cause in this walkthrough |
|---|---|---|
| 200 / 201 | Success / created | Normal |
| 400 | Bad input | Missing field, invalid email, photo over 5 MB |
| 401 | Not authenticated | No token, expired token, token missing in Postman |
| 403 | Not allowed | Citizen token used on an admin endpoint |
| 404 | Not found | Wrong id, or a hidden report viewed by a citizen |
| 409 | Conflict | Duplicate email, second vote/upvote, illegal status transition |
| 500 | Server error | Unexpected fault; check the service console |

---

## What to show in a viva (manual only)

1. Swagger 8081: register and login, copy the token.
2. Postman: admin creates a poll, citizen votes once, second vote returns 409.
3. Postman: citizen submits a report, admin moves it to IN_PROGRESS.
4. Postman: citizen inbox shows the notification row.
5. Postman: citizen token on the user-admin endpoint returns 403; admin token returns 200.
6. Notification service console shows `Inbox row saved` and `Report-status email dispatched`; the email service console shows `[email:dev] would send ->`.

The scripted alternatives (`scripts/e2e.sh` for CI and `scripts/backend-smoke.mjs` for a quick repeat run) exist, but they are not used in this manual walkthrough.
