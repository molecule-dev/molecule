import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module).href)
const provider = createProvider({
  apiKey: 'rust-gemini-fixture',
  baseUrl,
  dimensions: 128,
  maxBatchSize: 1,
})
const query = await provider.embed({
  input: ['rust-gemini-decimal-usage', 'rust-gemini-invalid-usage'],
  task: 'question-answering',
  inputType: 'query',
})
const multimodal = await provider.embedContent({
  inputs: [
    {
      text: '\uFEFFrust-caption <|image|> <|audio|>\uFEFF',
      image: { mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) },
      audio: { mimeType: 'audio/wav', data: 'gs://rust-fixture/rust-sample.wav' },
    },
  ],
})
process.stdout.write(JSON.stringify([query, multimodal]))
