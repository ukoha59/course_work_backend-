# AftaClass backend

Run the backend from this directory with `npm start`. It listens on port `3002` by default; set `PORT` to change it. API routes accept paths with or without the `/api` prefix. The service enables cross-origin requests for browser clients.

## MongoDB setup

Set `MONGODB_URI` in `backend/.env` to the MongoDB Atlas connection string. Keep the real connection string private. The server uses the `aftaclass_DB` database with the `lessons` and `order` collections. If `lessons` is empty at startup, the server seeds it from `lessons.json`; existing lessons are left unchanged. Cart contents are kept in server memory and are cleared when the backend restarts.

## API

- `GET /lessons` or `GET /api/lessons` - return lessons; optional `search` or `q` searches lesson text and numeric attributes.
- `GET /search?q=...` - search lessons.
- `PUT /lessons/:id` - update lesson fields.
- `POST /order` or `POST /orders` - save an order with a name, phone, optional email, lesson details, seat count, and calculated total.
- `GET /enrolment/:lessonid` - return the purchased seat count and current availability for one lesson.
- `GET /cart/:cartId` - read cart items and quantities.
- `POST /cart/:cartId/items` - add one seat to a cart using `{ "lessonId": 1 }`.
- `DELETE /cart/:cartId/items/:lessonId` - remove one seat from a cart.
- `GET /images/:filename` - serve an image from the backend `images` directory.

## Links
Frontend_live_link: https://ukoha59.github.io/coursework_frontend/
Backend_server_url: https://course-work-backend.onrender.com
Backend_repo: https://github.com/ukoha59/course_work_backend-.git