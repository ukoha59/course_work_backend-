const express = require('express')
const path = require('path')
const lessons = require('./lessons.json')
const DATABASE_NAME = 'coursework_database'
const MAX_AVAILABLE_SEATS = 5
require('dotenv').config({ path: path.join(__dirname, '.env') })
const { MongoClient } = require('mongodb')
const cors = require('cors')

const app = express()
let client
let database

app.use(cors())
app.use(express.json())

app.get('/api/lessons', async (req, res) => {
  const lessonDocuments = await getCollection('lessons')
    .find()
    .sort({ _id: 1 })
    .toArray()

  res.json(lessonDocuments.map(toLesson))

  // return res.json(lessons)
})

app.get('/api/enrolments', async (req, res) => {
  const studentNames = await getCollection('bookings').distinct('userName', {
    userName: { $type: 'string' }
  })
  const uniqueStudentNames = new Set(
    studentNames.map((name) => name.trim().toLowerCase()).filter(Boolean)
  )

  res.json({ enrolledStudentCount: uniqueStudentNames.size })
})

app.get('/api/teachers', async (req, res) => {
  const teacherNames = await getCollection('lessons').distinct('instructor', {
    instructor: { $type: 'string' }
  })
  const teachers = [...new Set(teacherNames.map((name) => name.trim()).filter(Boolean))]
    .sort((first, second) => first.localeCompare(second, undefined, { sensitivity: 'base' }))

  res.json(teachers)
})

app.get('/api/cart/:cartId', async (req, res) => {
  res.json({ items: await getCartItems(req.params.cartId) })
})

app.post('/api/cart/:cartId/items', async (req, res) => {
  const lessonId = Number(req.body && req.body.lessonId)
  const lesson = await getCollection('lessons').findOne({ _id: lessonId })

  if (!lesson) {
    return res.status(404).json({ error: 'Lesson not found.' })
  }

  if (lesson.availableSeats < 1) {
    return res.status(409).json({ error: 'This lesson is fully booked.' })
  }

  await getCollection('carts').updateOne(
    { _id: req.params.cartId },
    { $addToSet: { lessonIds: lessonId } },
    { upsert: true }
  )

  res.status(201).json({ items: await getCartItems(req.params.cartId) })
})

app.delete('/api/cart/:cartId/items/:lessonId', async (req, res) => {
  const lessonId = Number(req.params.lessonId)

  await getCollection('carts').updateOne(
    { _id: req.params.cartId },
    { $pull: { lessonIds: lessonId } }
  )

  res.json({ items: await getCartItems(req.params.cartId) })
})

app.post('/api/checkout/:cartId', async (req, res) => {
  const userName = typeof (req.body && req.body.userName) === 'string'
    ? req.body.userName.trim()
    : ''

  if (!userName) {
    return res.status(400).json({ error: 'Please enter your name.' })
  }

  const session = client.startSession()
  let booking

  try {
    await session.withTransaction(async () => {
      const cart = await getCollection('carts').findOne(
        { _id: req.params.cartId },
        { session }
      )

      if (!cart || cart.lessonIds.length === 0) {
        throw new CheckoutError(400, 'Your cart is empty.')
      }

      const lessonDocuments = await getCollection('lessons')
        .find({ _id: { $in: cart.lessonIds } }, { session })
        .toArray()
      const selectedLessons = cart.lessonIds.map((id) =>
        lessonDocuments.find((lesson) => lesson._id === id)
      )

      if (selectedLessons.some((lesson) => !lesson)) {
        throw new CheckoutError(409, 'A lesson in your cart is no longer available.')
      }

      const unavailableLesson = selectedLessons.find((lesson) => lesson.availableSeats < 1)

      if (unavailableLesson) {
        throw new CheckoutError(
          409,
          `${unavailableLesson.title} no longer has any seats available. Remove it from your cart to continue.`
        )
      }

      booking = selectedLessons.map((lesson) => ({
        ...toLesson(lesson),
        availableSeats: lesson.availableSeats - 1,
        remainingSeats: lesson.availableSeats - 1
      }))

      for (const lesson of selectedLessons) {
        const result = await getCollection('lessons').updateOne(
          { _id: lesson._id, availableSeats: { $gt: 0 } },
          { $inc: { availableSeats: -1 } },
          { session }
        )

        if (result.modifiedCount !== 1) {
          throw new CheckoutError(
            409,
            `${lesson.title} no longer has any seats available. Remove it from your cart to continue.`
          )
        }
      }

      await getCollection('carts').deleteOne(
        { _id: req.params.cartId },
        { session }
      )
      await getCollection('bookings').insertOne({
        userName,
        lessons: booking,
        createdAt: new Date()
      }, { session })
    })

    res.json({
      message: 'Your lessons have been booked successfully.',
      userName,
      lessons: booking
    })
  } catch (error) {
    if (error instanceof CheckoutError) {
      return res.status(error.status).json({ error: error.message })
    }

    throw error
  } finally {
    await session.endSession()
  }
})

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' })
})

app.use(express.static(path.join(__dirname, '..', 'frontend')))

app.use((error, req, res, next) => {
  console.error('Request failed:', error)
  res.status(500).json({ error: 'An unexpected server error occurred.' })
})

async function getCartItems(cartId) {
  const cart = await getCollection('carts').findOne({ _id: cartId })

  if (!cart || cart.lessonIds.length === 0) {
    return []
  }

  const lessonDocuments = await getCollection('lessons')
    .find({ _id: { $in: cart.lessonIds } })
    .toArray()
  const lessonsById = new Map(lessonDocuments.map((lesson) => [lesson._id, lesson]))

  return cart.lessonIds
    .map((id) => lessonsById.get(id))
    .filter(Boolean)
    .map(toLesson)
}

function getCollection(name) {
  if (!database) {
    throw new Error('The database connection has not been initialized.')
  }

  return database.collection(name)
}

function toLesson(document) {
  const { _id, ...lesson } = document
  return { ...lesson, id: _id }
}

class CheckoutError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function connectToDatabase() {
  const uri = process.env.MONGODB_URI

  if (!uri) {
    throw new Error('MONGODB_URI must be set in the environment or .env file.')
  }

  client = new MongoClient(uri)
  await client.connect()
  database = client.db(DATABASE_NAME)

  const lessonsCollection = getCollection('lessons')
  if (await lessonsCollection.countDocuments() === 0) {
    await lessonsCollection.insertMany(lessons.map(({ id, ...lesson }) => ({
      ...lesson,
      _id: id
    })))
  }

  await lessonsCollection.updateMany(
    { availableSeats: { $gt: MAX_AVAILABLE_SEATS } },
    { $set: { availableSeats: MAX_AVAILABLE_SEATS } }
  )

  console.log('Connected to MongoDB.')
}

if (require.main === module) {
  connectToDatabase()
    .then(() => {
      const port = process.env.PORT || 3000
      app.listen(port, () => {
        console.log(`AftaClass server listening on port ${port}`)
      })
    })
    .catch(async (error) => {
      console.error('Failed to start the server:', error)
      if (client) await client.close()
      process.exitCode = 1
    })
}

module.exports = app
