import { generateText, jsonSchema, Output } from 'ai';
import type { JSONSchema7 } from 'ai';

type ContentPart = { inlineData: { mimeType: string; data: string } } | { text: string };
type Schema = { type: string; properties?: Record<string, Schema>; items?: Schema; required?: string[]; description?: string };

function toJsonSchema(schema: Schema): JSONSchema7 {
  return {
    type: schema.type.toLowerCase() as 'object' | 'array' | 'string' | 'number' | 'integer',
    ...(schema.properties && { properties: Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, toJsonSchema(value)])) }),
    ...(schema.items && { items: toJsonSchema(schema.items) }),
    ...(schema.required && { required: schema.required }),
    ...(schema.description && { description: schema.description }),
  };
}

export class GatewayAI {
  models = {
    generateContent: async ({ model, contents, config }: {
      model: string;
      contents: string | { parts: ContentPart[] };
      config: { responseSchema: Schema; responseMimeType?: string; thinkingConfig?: unknown };
    }) => {
      const parts: ContentPart[] = typeof contents === 'string' ? [{ text: contents }] : contents.parts;
      const { output } = await generateText({
        model: `google/${model}`,
        output: Output.object({ schema: jsonSchema(toJsonSchema(config.responseSchema)) }),
        messages: [{ role: 'user', content: parts.map((part) => 'text' in part
          ? { type: 'text' as const, text: part.text }
          : { type: 'file' as const, mediaType: part.inlineData.mimeType, data: part.inlineData.data }) }],
      });
      return { text: JSON.stringify(output) };
    },
  };
}
