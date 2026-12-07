const express = require('express')
const path = require('path')
const fs = require('fs')
const { MongoClient, ObjectId } = require('mongodb')
const seedLessons = require('./lessons.json')

// Load environment variables from .env
require('dotenv').config({ path: path.join(__dirname, '.env') })

const app = express()
const port = process.env.PORT || 3002

// Enable CORS (Access-Control-Allow-Origin is required for browser fetch from GitHub Pages / localhost)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200)
  }
  next()
})

// Parse JSON request bodies
app.use(express.json())

// 1. Logger Middleware: outputs all requests to the server console
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`)
  next()
})

// Allow optional /api prefix (e.g. /api/lessons -> /lessons)
app.use((req, res, next) => {
  if (req.url.startsWith('/api/')) {
    req.url = req.url.slice(4)
  }
  next()
})

// 2. Static File Middleware: returns lesson images or 404 JSON error if missing
app.use('/images', (req, res) => {
  const imagePath = path.join(__dirname, 'images', path.basename(req.path))
  fs.stat(imagePath, (err, stats) => {
    if (err || !stats.isFile()) {
      return res.status(404).json({ error: 'Image file does not exist.' })
    }
    res.sendFile(imagePath)
  })
})

// MongoDB Atlas connection using the native Node.js driver
const client = new MongoClient(process.env.MONGODB_URI)
let lessonsCollection
let orderCollection

async function connectDB() {
  try {
    await client.connect()
    const db = client.db('aftaclass_DB')
    const lessons = db.collection('lessons')
    const orders = db.collection('order')

    if (await lessons.countDocuments() === 0) {
      await lessons.insertMany(seedLessons.map(({ id, ...lesson }) => ({
        id,
        ...lesson
      })))
      console.log(`Seeded ${seedLessons.length} lessons from lessons.json`)
    }

    lessonsCollection = lessons
    orderCollection = orders
    console.log('Connected to MongoDB Atlas (aftaclass_DB: lessons, order)')
  } catch (err) {
    console.error('Failed to connect to MongoDB Atlas, retrying in 5 seconds:', err.message)
    setTimeout(connectDB, 5000)
  }
}
connectDB()

// Check database readiness before handling API routes
app.use((req, res, next) => {
  if (!lessonsCollection || !orderCollection) {
    return res.status(503).json({ error: 'Database is connecting, please try again.' })
  }
  next()
})

// Build a filter to search lessons across text and numeric attributes
function buildSearchFilter(query) {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(escaped, 'i')
  const numQuery = Number(query)

  const conditions = [
    { title: { $regex: regex } },
    { subject: { $regex: regex } },
    { topic: { $regex: regex } },
    { location: { $regex: regex } },
    { description: { $regex: regex } },
    { instructor: { $regex: regex } }
  ]

  if (!isNaN(numQuery)) {
    conditions.push({ price: numQuery }, { availableSeats: numQuery }, { space: numQuery })
  }

  return { $or: conditions }
}

// GET /lessons: return all lessons as JSON (supports optional ?search= query)
app.get('/lessons', async (req, res) => {
  try {
    const search = (req.query.search || req.query.q || '').trim()
    const filter = search ? buildSearchFilter(search) : {}
    const lessons = await lessonsCollection.find(filter).sort({ id: 1 }).toArray()
    res.json(lessons)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// [Challenge] GET /search?q=...: search lessons across attributes
app.get('/search', async (req, res) => {
  try {
    const query = (req.query.q || req.query.query || req.query.search || '').trim()
    const filter = query ? buildSearchFilter(query) : {}
    const results = await lessonsCollection.find(filter).sort({ id: 1 }).toArray()
    res.json(results)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// PUT /lessons/:id: update any attribute in a lesson (e.g. availableSeats)
app.put('/lessons/:id', async (req, res) => {
  try {
    const rawId = req.params.id
    const numericId = Number(rawId)
    const filter = Number.isInteger(numericId)
      ? { id: numericId }
      : ObjectId.isValid(rawId)
        ? { _id: new ObjectId(rawId) }
        : null

    if (!filter) {
      return res.status(400).json({ error: 'Invalid lesson ID.' })
    }

    const updateData = { ...(req.body || {}) }
    delete updateData._id
    if (updateData.id !== undefined) updateData.id = Number(updateData.id)
    if (updateData.price !== undefined) updateData.price = Number(updateData.price)
    if (updateData.availableSeats !== undefined) updateData.availableSeats = Number(updateData.availableSeats)
    if (updateData.space !== undefined) updateData.space = Number(updateData.space)

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'No fields provided to update.' })
    }

    const result = await lessonsCollection.updateOne(filter, { $set: updateData })
    if (result.matchedCount === 0) {
      return res.status(404).json({ error: 'Lesson not found.' })
    }

    const updated = await lessonsCollection.findOne(filter)
    res.json({ message: 'Lesson updated successfully.', lesson: updated })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// POST /order (or /orders): save a new order to the 'order' collection
app.post(['/order', '/orders'], async (req, res) => {
  try {
    const body = req.body || {}
    const name = String(body.name || '').trim()
    const phone = String(body.phone || '').trim()
    const email = typeof body.email === 'string' ? body.email.trim() : ''
    const lessons = Array.isArray(body.lessons) ? body.lessons : []
    const lessonIds = Array.isArray(body.lessonIds)
      ? body.lessonIds
      : lessons.map((item) => item.id)
    const space = Number(body.space) || lessons.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0)
    const totalPrice = lessons.reduce(
      (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
      0
    )

    if (!name || !/^[a-zA-Z\s]+$/.test(name)) {
      return res.status(400).json({ error: 'Name is required and must contain letters only.' })
    }

    if (!phone || !/^\d+$/.test(phone)) {
      return res.status(400).json({ error: 'Phone number is required and must contain numbers only.' })
    }

    const orderDoc = {
      name,
      phone,
      email,
      lessonIds,
      lessons,
      space,
      totalPrice,
      createdAt: new Date()
    }

    const result = await orderCollection.insertOne(orderDoc)
    res.status(201).json({
      message: 'Order placed successfully.',
      orderId: result.insertedId,
      order: orderDoc
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// [Challenge] GET /enrolment/:lessonid: return total purchased slots for a lesson
app.get('/enrolment/:lessonid', async (req, res) => {
  try {
    const lessonId = Number(req.params.lessonid)
    if (!Number.isInteger(lessonId)) {
      return res.status(400).json({ error: 'Invalid lesson ID.' })
    }

    const lesson = await lessonsCollection.findOne({ id: lessonId })
    if (!lesson) {
      return res.status(404).json({ error: 'Lesson not found.' })
    }

    const orders = await orderCollection
      .find({ $or: [{ 'lessons.id': lessonId }, { lessonIds: lessonId }] })
      .toArray()

    let enrolment = 0
    for (const order of orders) {
      if (Array.isArray(order.lessons) && order.lessons.some((item) => item.id === lessonId)) {
        for (const item of order.lessons) {
          if (item.id === lessonId) {
            enrolment += Number(item.quantity) || 1
          }
        }
      } else if (Array.isArray(order.lessonIds)) {
        if (order.lessonIds.length === 1) {
          enrolment += Number(order.space) || 1
        } else {
          enrolment += order.lessonIds.filter((id) => id === lessonId).length
        }
      }
    }

    res.json({
      lessonId,
      lessonTitle: lesson.title,
      enrolment,
      availableSeats: lesson.availableSeats
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// In-memory shopping cart storage: { cartId: { lessonId: quantity } }
const carts = {}

async function getCartItems(cartId) {
  const cart = carts[cartId] || {}
  const lessons = await lessonsCollection.find({}).sort({ id: 1 }).toArray()
  return lessons
    .filter((lesson) => cart[lesson.id])
    .map((lesson) => ({ ...lesson, quantity: cart[lesson.id] }))
}

// GET /cart/:cartId: return shopping cart items
app.get('/cart/:cartId', async (req, res) => {
  try {
    const items = await getCartItems(req.params.cartId)
    res.json({ items })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// POST /cart/:cartId/items: add one seat to the shopping cart
app.post('/cart/:cartId/items', async (req, res) => {
  try {
    const cartId = req.params.cartId
    const lessonId = Number((req.body || {}).lessonId)
    const lesson = await lessonsCollection.findOne({ id: lessonId })

    if (!lesson) {
      return res.status(404).json({ error: 'Lesson not found.' })
    }

    if (!carts[cartId]) carts[cartId] = {}
    const currentQty = carts[cartId][lessonId] || 0
    if (currentQty >= lesson.availableSeats) {
      return res.status(409).json({ error: 'This lesson is fully booked.' })
    }

    carts[cartId][lessonId] = currentQty + 1
    const items = await getCartItems(cartId)
    res.status(201).json({ items })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// DELETE /cart/:cartId/items/:lessonId: remove one seat from the shopping cart
app.delete('/cart/:cartId/items/:lessonId', async (req, res) => {
  try {
    const cartId = req.params.cartId
    const lessonId = Number(req.params.lessonId)

    if (carts[cartId] && carts[cartId][lessonId]) {
      carts[cartId][lessonId] -= 1
      if (carts[cartId][lessonId] <= 0) {
        delete carts[cartId][lessonId]
      }
    }

    const items = await getCartItems(cartId)
    res.json({ items })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.listen(port, () => {
  console.log(`Server listening on port ${port}`)
})

module.exports = app