import 'dotenv/config'
import readline from 'readline'
import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
})

function ask(prompt: string): Promise<string> {
  return new Promise((resolve) => rl.question(prompt, (answer) => resolve(answer.trim())))
}

async function main() {
  const apiId = Number(process.env.TG_API_ID || (await ask('TG_API_ID: ')))
  const apiHash = (process.env.TG_API_HASH || (await ask('TG_API_HASH: '))).trim()

  if (!apiId || !apiHash) {
    console.error('TG_API_ID и TG_API_HASH обязательны (получите на https://my.telegram.org).')
    process.exit(1)
  }

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
  })

  await client.start({
    phoneNumber: async () => await ask('Номер телефона (в формате +375...): '),
    password: async () => await ask('Пароль 2FA (если включён, иначе Enter): '),
    phoneCode: async () => await ask('Код из Telegram/SMS: '),
    onError: (err) => console.error('Ошибка входа:', err),
  })

  const session = client.session.save() as unknown as string
  console.log('\n=== ГОТОВО! Скопируйте строку ниже в Railway Variables (TG_SESSION_1 или TG_SESSION_2) ===\n')
  console.log(session)
  console.log('\n=== Никому не передавайте эту строку — она даёт полный доступ к аккаунту ===\n')

  await client.disconnect()
  rl.close()
}

void main()
