import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../middleware'
import { invalidateAuthTokenCache } from '../middleware/auth'
import { getDb } from '../config/database'
import { invalidateCurrentUserCache } from '../services/authService'
import { hashPassword } from '../utils'

const router = Router()

function requireAdmin(req: AuthenticatedRequest, res: any, next: any) {
  const actor = req.user
  if (!actor) {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }
  if (actor.role !== 'admin') {
    res.status(403).json({ message: 'Forbidden' })
    return
  }
  next()
}

// GET /api/users — список пользователей
router.get('/', requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb()
  const users = await db.all<any>('SELECT id, name FROM users ORDER BY name')
  res.json(users)
}))

// GET /api/users/operators-today?date=YYYY-MM-DD — операторы, работающие в указанную дату (по user_shifts)
router.get('/operators-today', asyncHandler(async (req: AuthenticatedRequest, res) => {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }
  const date = String((req.query as any)?.date ?? '').trim().slice(0, 10)
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    res.status(400).json({ message: 'date=YYYY-MM-DD required' })
    return
  }
  const db = await getDb()
  const rows = await db.all<any>(
    `SELECT u.id, u.name
     FROM user_shifts s
     JOIN users u ON u.id = s.user_id
     WHERE s.work_date = ?
     ORDER BY u.name`,
    targetDate
  )
  // Если смен нет — отдаём всех активных пользователей, чтобы можно было назначить исполнителя
  if (!Array.isArray(rows) || rows.length === 0) {
    const all = await db.all<any>('SELECT id, name FROM users ORDER BY name')
    res.json(all)
    return
  }
  res.json(rows)
}))

/** GET /api/users/assignable?date=&department_id= — в смене + все (для любого авторизованного) */
router.get('/assignable', asyncHandler(async (req: AuthenticatedRequest, res) => {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }
  const date = String((req.query as any)?.date ?? '').trim().slice(0, 10)
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10)
  const deptRaw = (req.query as any)?.department_id
  const departmentId =
    deptRaw != null && String(deptRaw).trim() !== '' && !Number.isNaN(Number(deptRaw))
      ? Number(deptRaw)
      : null

  const db = await getDb()
  const deptClause = departmentId != null ? ' AND u.department_id = ?' : ''
  const deptParams = departmentId != null ? [departmentId] : []

  const onShift = await db.all<any>(
    `SELECT u.id, u.name, u.department_id
     FROM user_shifts s
     JOIN users u ON u.id = s.user_id
     WHERE s.work_date = ?${deptClause}
     ORDER BY u.name`,
    [targetDate, ...deptParams]
  )

  const all = await db.all<any>(
    `SELECT u.id, u.name, u.department_id
     FROM users u
     WHERE 1=1${deptClause}
     ORDER BY u.name`,
    deptParams
  )

  res.json({
    onShift: Array.isArray(onShift) ? onShift : [],
    all: Array.isArray(all) ? all : [],
  })
}))

// GET /api/users/all — полный список пользователей с деталями
router.get('/all', requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb()
  const users = await db.all<any>(`
    SELECT u.id, u.name, u.email, u.role, u.created_at,
           LENGTH(u.api_token) > 0 as has_api_token,
           u.department_id,
           d.name as department_name,
           COALESCE(u.hourly_rate, 0) as hourly_rate,
           u.signing_basis,
           u.name_genitive
    FROM users u
    LEFT JOIN departments d ON d.id = u.department_id
    ORDER BY u.name
  `)
  res.json(users)
}))

// POST /api/users — создать пользователя
router.post('/', requireAdmin, asyncHandler(async (req, res) => {
  const { name, email, password, role, department_id, hourly_rate, signing_basis, name_genitive } = req.body
  const db = await getDb()

  // Проверяем, существует ли пользователь с таким email
  const existingUser = await db.get<any>('SELECT id FROM users WHERE email = ?', [email])
  if (existingUser) {
    res.status(400).json({ message: 'Пользователь с таким email уже существует' })
    return
  }

  // Хэшируем пароль
  const hashedPassword = hashPassword(password)

  // Генерируем API токен
  const apiToken = require('crypto').randomBytes(32).toString('hex')

  const deptId = department_id != null && department_id !== '' ? Number(department_id) : null
  const rateRaw = hourly_rate != null && hourly_rate !== '' ? Number(hourly_rate) : 0
  const rate = Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : 0
  const basis = typeof signing_basis === 'string' ? signing_basis.trim() : ''
  const nameGenitive = typeof name_genitive === 'string' ? name_genitive.trim() : ''
  const result = await db.run(`
    INSERT INTO users (name, email, password_hash, role, api_token, department_id, hourly_rate, signing_basis, name_genitive, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `, [name, email, hashedPassword, role || 'user', apiToken, Number.isFinite(deptId) ? deptId : null, rate, basis || null, nameGenitive || null])

  res.json({
    id: result.lastID,
    name,
    email,
    role: role || 'user',
    department_id: Number.isFinite(deptId) ? deptId : null,
    hourly_rate: rate,
    signing_basis: basis,
    name_genitive: nameGenitive,
  })
}))

// PUT /api/users/:id — обновить пользователя
router.put('/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { id } = req.params
  const { name, email, role, department_id, hourly_rate, signing_basis, name_genitive } = req.body
  const db = await getDb()

  // Проверяем, существует ли другой пользователь с таким email
  const existingUser = await db.get<any>('SELECT id FROM users WHERE email = ? AND id != ?', [email, id])
  if (existingUser) {
    res.status(400).json({ message: 'Пользователь с таким email уже существует' })
    return
  }

  const deptId = department_id != null && department_id !== '' ? Number(department_id) : null
  const rateRaw = hourly_rate != null && hourly_rate !== '' ? Number(hourly_rate) : 0
  const rate = Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : 0
  const basisSql = Object.prototype.hasOwnProperty.call(req.body, 'signing_basis')
    ? ', signing_basis = ?'
    : ''
  const genitiveSql = Object.prototype.hasOwnProperty.call(req.body, 'name_genitive')
    ? ', name_genitive = ?'
    : ''
  const basis = typeof signing_basis === 'string' ? signing_basis.trim() : ''
  const nameGenitive = typeof name_genitive === 'string' ? name_genitive.trim() : ''
  await db.run(`
    UPDATE users
    SET name = ?, email = ?, role = ?, department_id = ?, hourly_rate = ?${basisSql}${genitiveSql}
    WHERE id = ?
  `, [
    name,
    email,
    role,
    Number.isFinite(deptId) ? deptId : null,
    rate,
    ...(basisSql ? [basis || null] : []),
    ...(genitiveSql ? [nameGenitive || null] : []),
    id,
  ])

  const numericId = Number(id)
  if (Number.isFinite(numericId)) {
    invalidateCurrentUserCache(numericId)
    invalidateAuthTokenCache(numericId)
  }

  res.json({ message: 'Пользователь обновлен' })
}))

// PUT /api/users/:id/password — сменить пароль пользователя (только админ)
router.put('/:id/password', requireAdmin, asyncHandler(async (req, res) => {
  const targetId = Number(req.params.id)
  if (!Number.isFinite(targetId) || targetId <= 0 || !Number.isInteger(targetId)) {
    res.status(400).json({ message: 'Некорректный id пользователя' })
    return
  }

  const { password } = req.body ?? {}
  if (typeof password !== 'string' || password.length < 6) {
    res.status(400).json({ message: 'Пароль должен содержать минимум 6 символов' })
    return
  }

  const db = await getDb()
  const existingUser = await db.get<any>('SELECT id FROM users WHERE id = ?', [targetId])
  if (!existingUser) {
    res.status(404).json({ message: 'Пользователь не найден' })
    return
  }

  const hashedPassword = hashPassword(password)
  await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashedPassword, targetId])

  invalidateCurrentUserCache(targetId)
  invalidateAuthTokenCache(targetId)

  res.json({ message: 'Пароль успешно обновлён' })
}))

// DELETE /api/users/:id — удалить пользователя
router.delete('/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { id } = req.params
  const db = await getDb()

  // Проверяем, есть ли заказы у пользователя
  const userOrders = await db.get<any>('SELECT COUNT(*) as count FROM orders WHERE userId = ?', [id])
  if (userOrders.count > 0) {
    res.status(400).json({ message: 'Нельзя удалить пользователя с активными заказами' })
    return
  }

  await db.run('DELETE FROM users WHERE id = ?', [id])
  const numericId = Number(id)
  if (Number.isFinite(numericId)) {
    invalidateCurrentUserCache(numericId)
    invalidateAuthTokenCache(numericId)
  }
  res.json({ message: 'Пользователь удален' })
}))

// POST /api/users/:id/reset-token — сбросить API токен
router.post('/:id/reset-token', asyncHandler(async (req, res) => {
  const { id } = req.params
  const db = await getDb()

  const actor = (req as AuthenticatedRequest).user
  if (!actor) {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }

  const targetId = Number(id)
  if (!Number.isFinite(targetId) || targetId <= 0) {
    res.status(400).json({ message: 'Некорректный id пользователя' })
    return
  }

  // Только админ или сам пользователь
  if (actor.role !== 'admin' && actor.id !== targetId) {
    res.status(403).json({ message: 'Недостаточно прав для сброса токена другого пользователя' })
    return
  }

  // Генерируем новый токен
  const newToken = require('crypto').randomBytes(32).toString('hex')

  await db.run('UPDATE users SET api_token = ? WHERE id = ?', [newToken, id])
  invalidateCurrentUserCache(targetId)
  invalidateAuthTokenCache(targetId)

  res.json({ api_token: newToken })
}))

// POST /api/users/fix-existing — исправить существующих пользователей (одноразовая функция)
router.post('/fix-existing', requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb()

  // Найти пользователей с пустыми API токенами
  const usersWithoutTokens = await db.all<any>('SELECT id, name FROM users WHERE api_token = "" OR api_token IS NULL')

  let fixedCount = 0
  for (const user of usersWithoutTokens) {
    const apiToken = require('crypto').randomBytes(32).toString('hex')
    await db.run('UPDATE users SET api_token = ? WHERE id = ?', [apiToken, user.id])
    fixedCount++
  }

  res.json({
    message: `Исправлено ${fixedCount} пользователей`,
    fixedUsers: usersWithoutTokens.length
  })
}))

export default router
