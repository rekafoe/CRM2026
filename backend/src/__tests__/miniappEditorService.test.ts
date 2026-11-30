import {
  assertMiniappCheckoutEditorDraftsOwned,
  createMiniappEditorDraft,
  getMiniappEditorDraft,
  updateMiniappEditorDraft,
} from '../services/miniappEditorService'
import { TelegramUserService } from '../services/telegramUserService'
import {
  createEditorDraft,
  getEditorDraft,
  updateEditorDraftPayload,
} from '../services/publicEditorDraftService'

jest.mock('../services/telegramUserService', () => ({
  TelegramUserService: { getCrmCustomerIdByChatId: jest.fn() },
}))
jest.mock('../services/publicEditorDraftService', () => ({
  createEditorDraft: jest.fn(),
  getEditorDraft: jest.fn(),
  updateEditorDraftPayload: jest.fn(),
  addEditorDraftFile: jest.fn(),
  listEditorDraftFiles: jest.fn(),
}))

const customerIdMock = TelegramUserService.getCrmCustomerIdByChatId as jest.Mock
const createMock = createEditorDraft as jest.Mock
const getMock = getEditorDraft as jest.Mock
const updateMock = updateEditorDraftPayload as jest.Mock

describe('Mini App editor draft ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    customerIdMock.mockResolvedValue(null)
  })

  it('creates a guest draft scoped to the Telegram chat', async () => {
    createMock.mockResolvedValue({ token: 'draft-token' })
    await createMiniappEditorDraft('42', {
      productId: 63,
      typeId: 1,
      sizeId: '11',
      mode: 'single',
      payload: { designState: { pages: [] } },
      customerId: 999,
      guestToken: 'attacker-owner',
    })
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      productId: 63,
      customerId: null,
      guestToken: 'telegram_miniapp:42',
    }))
  })

  it('allows the owner and rejects the same token from another chat', async () => {
    getMock.mockResolvedValue({
      token: 'draft-token', status: 'draft', customer_id: null,
      guest_token: 'telegram_miniapp:42', payloadParsed: {},
    })
    await expect(getMiniappEditorDraft('42', 'draft-token')).resolves.toMatchObject({ token: 'draft-token' })
    await expect(getMiniappEditorDraft('43', 'draft-token')).rejects.toMatchObject({
      code: 'MINIAPP_EDITOR_DRAFT_NOT_FOUND',
    })
  })

  it('does not accept client supplied owner fields during autosave', async () => {
    customerIdMock.mockResolvedValue(77)
    getMock.mockResolvedValue({
      token: 'draft-token', status: 'draft', customer_id: 77,
      guest_token: null, payloadParsed: {},
    })
    updateMock.mockResolvedValue({ token: 'draft-token' })
    await updateMiniappEditorDraft('42', 'draft-token', {
      designState: { pages: [] }, customerId: 999, guestToken: 'other',
    })
    expect(updateMock).toHaveBeenCalledWith('draft-token', expect.objectContaining({
      customerId: 77,
      guestToken: undefined,
    }))
  })

  it('checks every editor token submitted in checkout', async () => {
    getMock.mockImplementation(async (token: string) => ({
      token, status: 'draft', customer_id: null,
      guest_token: token === 'owned' ? 'telegram_miniapp:42' : 'telegram_miniapp:43',
      payloadParsed: {},
    }))
    const items = [{ params: { editorDraftToken: 'owned' } }]
    await expect(assertMiniappCheckoutEditorDraftsOwned('42', items)).resolves.toBeUndefined()
    items.push({ params: { editorDraftToken: 'foreign' } })
    await expect(assertMiniappCheckoutEditorDraftsOwned('42', items)).rejects.toMatchObject({
      code: 'MINIAPP_EDITOR_DRAFT_NOT_FOUND',
    })
  })
})
