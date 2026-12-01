import { type ChangeEvent, useState } from 'react'

import { Input, Select, Textarea } from '@molecule/app-ui-react'

/** Checks contextual event typing at the consumer's JSX call site. */
export function EditableFields() {
  const [value, setVal] = useState('')
  return (
    <>
      <Input value={value} onChange={(e) => setVal(e.target.value)} />
      <Textarea value={value} onChange={(e) => setVal(e.target.value)} />
      <Select
        options={[{ value: 'one', label: 'One' }]}
        value={value}
        onChange={(e) => setVal(e.target.value)}
      />
    </>
  )
}

/** Existing handlers can still opt into React's full event type. */
export const inputWithReactHandler = (
  <Input onChange={(event: ChangeEvent<HTMLInputElement>) => event.nativeEvent.stopPropagation()} />
)
