import type { Request, Response } from 'express'
import { blockSensitiveStaticPath } from '../middleware/blockSensitiveStaticPath'

function mockReqRes(pathValue: string) {
  const req = { path: pathValue, url: pathValue } as Request
  const status = jest.fn().mockReturnThis()
  const json = jest.fn().mockReturnThis()
  const res = { status, json } as unknown as Response
  const next = jest.fn()
  return { req, res, status, json, next }
}

describe('blockSensitiveStaticPath', () => {
  it('returns 400 on malformed percent-encoding instead of throwing', () => {
    const { req, res, status, next } = mockReqRes('/%E0%A4%A')
    blockSensitiveStaticPath(req, res, next)
    expect(status).toHaveBeenCalledWith(400)
    expect(next).not.toHaveBeenCalled()
  })

  it('blocks traversal and encoded slashes', () => {
    for (const p of ['/..%2fsecret.png', '/%2e%2e/data.db', '/orders%2f1.jpg', '/orders%5c1.jpg']) {
      const { req, res, status, next } = mockReqRes(p)
      blockSensitiveStaticPath(req, res, next)
      expect(status).toHaveBeenCalledWith(400)
      expect(next).not.toHaveBeenCalled()
    }
  })

  it('blocks database files and sidecars', () => {
    for (const p of ['/data.db', '/backup.sqlite3', '/database.sql', '/data.db-wal']) {
      const { req, res, status, next } = mockReqRes(p)
      blockSensitiveStaticPath(req, res, next)
      expect(status).toHaveBeenCalledWith(404)
      expect(next).not.toHaveBeenCalled()
    }
  })

  it('allows normal image paths', () => {
    const { req, res, next } = mockReqRes('/photo-123.jpg')
    blockSensitiveStaticPath(req, res, next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})
