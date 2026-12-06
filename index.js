const express = require('express')
const path = require('path')
const lessons = require('./lessons.json')
const DATABASE_NAME = 'coursework_database'
const MAX_AVAILABLE_SEATS = 5
const CART_RESERVATION_TTL_MS = 15 * 60 * 1000
require('dotenv').config({ path: path.join(__dirname, '.env') })
const { MongoClient } = require('mongodb')
const cors = require('cors')

const app = express()
let client
let database

app.use(cors())
app.use(express.json())

app.get('/api/lessons', async (req, res) => {
  await releaseExpiredReservations()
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
  await releaseExpiredReservations(req.params.cartId)
  res.json({ items: await getCartItems(req.params.cartId) })
})

app.post('/api/cart/:cartId/items', async (req, res) => {
  const lessonId = Number(req.body && req.body.lessonId)

  if (!Number.isSafeInteger(lessonId) || lessonId < 1) {
    return res.status(400).json({ error: 'A valid lesson ID is required.' })
  }

  await releaseExpiredReservations()
  const session = client.startSession()

  try {
    await session.withTransaction(async () => {
      const lesson = await getCollection('lessons').findOne(
        { _id: lessonId },
        { session }
      )

      if (!lesson) {
        throw new ApiError(404, 'Lesson not found.')
      }

      if (lesson.availableSeats < 1) {
        throw new ApiError(409, 'This lesson is fully booked.')
      }

      const result = await getCollection('lessons').updateOne(
        { _id: lessonId, availableSeats: { $gt: 0 } },
        { $inc: { availableSeats: -1 } },
        { session }
      )

      if (result.modifiedCount !== 1) {
        throw new ApiError(409, 'This lesson is fully booked.')
      }

      await getCollection('carts').updateOne(
        { _id: req.params.cartId },
        {
          $push: {
            lessonIds: lessonId,
            reservedLessonIds: lessonId
          },
          $set: {
            reservationExpiresAt: new Date(Date.now() + CART_RESERVATION_TTL_MS)
          }
        },
        { upsert: true, session }
      )
    })

    res.status(201).json({ items: await getCartItems(req.params.cartId) })
  } catch (error) {
    if (error instanceof ApiError) {
      return res.status(error.status).json({ error: error.message })
    }

    throw error
  } finally {
    await session.endSession()
  }
})

app.delete('/api/cart/:cartId/items/:lessonId', async (req, res) => {
  const lessonId = Number(req.params.lessonId)
  await releaseExpiredReservations(req.params.cartId)
  const session = client.startSession()

  try {
    await session.withTransaction(async () => {
      const cart = await getCollection('carts').findOne(
        { _id: req.params.cartId },
        { session }
      )

      if (!cart || !Array.isArray(cart.lessonIds)) {
        return
      }

      const lessonIds = [...cart.lessonIds]
      const cartItemIndex = lessonIds.indexOf(lessonId)

      if (cartItemIndex < 0) {
        return
      }

      lessonIds.splice(cartItemIndex, 1)

      const reservedLessonIds = Array.isArray(cart.reservedLessonIds)
        ? [...cart.reservedLessonIds]
        : []
      const reservationIndex = reservedLessonIds.indexOf(lessonId)

      if (reservationIndex >= 0) {
        reservedLessonIds.splice(reservationIndex, 1)
        await getCollection('lessons').updateOne(
          { _id: lessonId, availableSeats: { $lt: MAX_AVAILABLE_SEATS } },
          { $inc: { availableSeats: 1 } },
          { session }
        )
      }

      await getCollection('carts').updateOne(
        { _id: req.params.cartId },
        {
          $set: {
            lessonIds,
            reservedLessonIds,
            reservationExpiresAt: reservedLessonIds.length ? cart.reservationExpiresAt : null
          }
        },
        { session }
      )
    })

    res.json({ items: await getCartItems(req.params.cartId) })
  } finally {
    await session.endSession()
  }
})

app.post('/api/checkout/:cartId', async (req, res) => {
  const userName = typeof (req.body && req.body.userName) === 'string'
    ? req.body.userName.trim()
    : ''

  if (!userName) {
    return res.status(400).json({ error: 'Please enter your name.' })
  }

  await releaseExpiredReservations()
  const session = client.startSession()
  let booking

  try {
    await session.withTransaction(async () => {
      const cart = await getCollection('carts').findOne(
        { _id: req.params.cartId },
        { session }
      )

      const lessonIds = cart && Array.isArray(cart.lessonIds) ? cart.lessonIds : []

      if (lessonIds.length === 0) {
        throw new ApiError(400, 'Your cart is empty.')
      }

      const lessonQuantities = countLessonIds(lessonIds)
      const reservedLessonIds = Array.isArray(cart.reservedLessonIds)
        ? cart.reservedLessonIds
        : []
      const reservedQuantities = countLessonIds(reservedLessonIds)
      const uniqueLessonIds = [...lessonQuantities.keys()]
      const lessonDocuments = await getCollection('lessons')
        .find({ _id: { $in: uniqueLessonIds } }, { session })
        .toArray()
      const selectedLessons = uniqueLessonIds.map((id) =>
        lessonDocuments.find((lesson) => lesson._id === id))

      if (selectedLessons.some((lesson) => !lesson)) {
        throw new ApiError(409, 'A lesson in your cart is no longer available.')
      }

      for (const lesson of selectedLessons) {
        const quantity = lessonQuantities.get(lesson._id)
        const reservedQuantity = Math.min(
          quantity,
          reservedQuantities.get(lesson._id) || 0
        )
        const quantityToReserve = quantity - reservedQuantity

        if (lesson.availableSeats < quantityToReserve) {
          throw new ApiError(
            409,
            `${lesson.title} no longer has enough seats available. Remove it from your cart to continue.`
          )
        }
      }

      for (const lesson of selectedLessons) {
        const quantity = lessonQuantities.get(lesson._id)
        const reservedQuantity = Math.min(
          quantity,
          reservedQuantities.get(lesson._id) || 0
        )
        const quantityToReserve = quantity - reservedQuantity

        if (quantityToReserve === 0) {
          continue
        }

        const result = await getCollection('lessons').updateOne(
          { _id: lesson._id, availableSeats: { $gte: quantityToReserve } },
          { $inc: { availableSeats: -quantityToReserve } },
          { session }
        )

        if (result.modifiedCount !== 1) {
          throw new ApiError(
            409,
            `${lesson.title} no longer has enough seats available. Remove it from your cart to continue.`
          )
        }
      }

      booking = selectedLessons.map((lesson) => {
        const quantity = lessonQuantities.get(lesson._id)
        const reservedQuantity = Math.min(
          quantity,
          reservedQuantities.get(lesson._id) || 0
        )
        const remainingSeats = lesson.availableSeats - (quantity - reservedQuantity)

        return {
          ...toLesson(lesson),
          quantity,
          availableSeats: remainingSeats,
          remainingSeats
        }
      })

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
    if (error instanceof ApiError) {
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
  const lessonQuantities = countLessonIds(
    cart && Array.isArray(cart.lessonIds) ? cart.lessonIds : []
  )

  if (lessonQuantities.size === 0) {
    return []
  }

  const lessonDocuments = await getCollection('lessons')
    .find({ _id: { $in: [...lessonQuantities.keys()] } })
    .toArray()
  const lessonsById = new Map(lessonDocuments.map((lesson) => [lesson._id, lesson]))

  return [...lessonQuantities.entries()]
    .map(([id, quantity]) => {
      const lesson = lessonsById.get(id)
      return lesson ? { ...toLesson(lesson), quantity } : null
    })
    .filter(Boolean)
}

async function releaseExpiredReservations(cartId) {
  const expiredCartFilter = {
    reservationExpiresAt: { $type: 'date', $lte: new Date() },
    reservedLessonIds: { $exists: true, $ne: [] }
  }

  if (cartId) {
    expiredCartFilter._id = cartId
  }

  const expiredCarts = await getCollection('carts')
    .find(expiredCartFilter)
    .toArray()

  for (const expiredCart of expiredCarts) {
    const session = client.startSession()

    try {
      await session.withTransaction(async () => {
        const cart = await getCollection('carts').findOne(
          { _id: expiredCart._id },
          { session }
        )

        if (
          !cart ||
          !cart.reservationExpiresAt ||
          cart.reservationExpiresAt > new Date() ||
          !Array.isArray(cart.reservedLessonIds) ||
          cart.reservedLessonIds.length === 0
        ) {
          return
        }

        const reservedQuantities = countLessonIds(cart.reservedLessonIds)
        const lessonIds = Array.isArray(cart.lessonIds) ? [...cart.lessonIds] : []

        for (const [lessonId, quantity] of reservedQuantities) {
          for (let seat = 0; seat < quantity; seat += 1) {
            const lessonIndex = lessonIds.indexOf(lessonId)

            if (lessonIndex < 0) {
              break
            }

            lessonIds.splice(lessonIndex, 1)
            await getCollection('lessons').updateOne(
              { _id: lessonId, availableSeats: { $lt: MAX_AVAILABLE_SEATS } },
              { $inc: { availableSeats: 1 } },
              { session }
            )
          }
        }

        await getCollection('carts').updateOne(
          { _id: cart._id },
          {
            $set: {
              lessonIds,
              reservedLessonIds: [],
              reservationExpiresAt: null
            }
          },
          { session }
        )
      })
    } finally {
      await session.endSession()
    }
  }
}

function countLessonIds(lessonIds) {
  return lessonIds.reduce((quantities, lessonId) => {
    quantities.set(lessonId, (quantities.get(lessonId) || 0) + 1)
    return quantities
  }, new Map())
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

class ApiError extends Error {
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
