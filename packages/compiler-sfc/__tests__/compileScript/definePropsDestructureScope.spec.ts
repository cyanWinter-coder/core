import { BindingTypes } from '@vue/compiler-core'
import { mergeDefaults } from '@vue/runtime-core'
import { transformSync } from 'esbuild'
import type { SFCScriptCompileOptions } from '../../src'
import { assertCode, compileSFCScript } from '../utils'

describe('sfc reactive props destructure scope stability', () => {
  function compile(src: string, options?: Partial<SFCScriptCompileOptions>) {
    return compileSFCScript(src, {
      inlineTemplate: true,
      ...options,
    })
  }

  /**
   * Evaluate a compiled non-inline component, shimming the `vue` helper
   * imports so the generated module can run inside `new Function`.
   */
  function loadComponent(content: string) {
    const { code } = transformSync(content, { target: 'es2022', loader: 'ts' })
    const vue: Record<string, any> = {
      mergeDefaults,
      defineComponent: (o: any) => o,
    }
    const shimmed = code.replace(
      /^import\s*\{([^}]*)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm,
      (_m, names: string) =>
        names
          .split(',')
          .map(n => {
            const [imported, alias] = n.split(/\s+as\s+/).map(s => s.trim())
            return `const ${alias || imported} = vue[${JSON.stringify(imported)}]`
          })
          .join('\n'),
    )
    return new Function('vue', `${shimmed}\nreturn _sfc_`)(vue) as {
      props: Record<string, any>
      setup: (props: any, ctx: any) => any
    }
  }

  test('resolves references to sibling props in runtime-declaration defaults', () => {
    const { content, bindings } = compile(
      `<script setup>
      const { foo, bar = foo, baz = foo + 1, obj = { x: foo } } =
        defineProps(['foo', 'bar', 'baz', 'obj'])
      console.log(bar, baz, obj)
      </script>`,
      { inlineTemplate: false, genDefaultAs: '_sfc_' },
    )

    expect(content).toMatch(`bar: (props) => (props["foo"])`)
    expect(content).toMatch(`baz: (props) => (props["foo"] + 1)`)
    expect(content).toMatch(`obj: (props) => ({ x: props["foo"] })`)
    // cross-prop defaults must be factories, not skipFactory values
    expect(content).not.toMatch(/__skip_bar/)
    expect(content).not.toMatch(/__skip_baz/)
    // no rewritten identifier leaking from the removed macro declaration
    expect(content).not.toMatch(/^\s*__props\.foo\s*$/m)
    assertCode(content)

    expect(bindings).toMatchObject({
      foo: BindingTypes.PROPS,
      bar: BindingTypes.PROPS,
      baz: BindingTypes.PROPS,
      obj: BindingTypes.PROPS,
    })

    const component = loadComponent(content)
    expect(typeof component.props.bar.default).toBe('function')
    expect(component.props.bar.default({ foo: 42 })).toBe(42)
    expect(component.props.baz.default({ foo: 41 })).toBe(42)
    expect(component.props.obj.default({ foo: 'x' })).toEqual({ x: 'x' })
  })

  test('resolves aliased sibling references to the public prop key', () => {
    const { content, bindings } = compile(
      `<script setup lang="ts">
      const { foo: f, bar = f } = defineProps<{
        foo: number
        bar?: number
      }>()
      console.log(bar, f)
      </script>
      <template>{{ bar }} {{ f }}</template>`,
    )

    // `f` is the local alias of public prop `foo`; the default factory
    // must access the public key, not the (non-existent) local `f`.
    expect(content).toMatch(
      `bar: { type: Number, required: false, default: (props) => (props["foo"]) }`,
    )
    expect(content).toMatch(`console.log(__props.bar, __props.foo)`)
    expect(content).toMatch(`_toDisplayString(__props.bar)`)
    expect(content).toMatch(`_toDisplayString(__props.foo)`)
    assertCode(content)

    expect(bindings!.f).toBe(BindingTypes.PROPS_ALIASED)
    expect((bindings as any).__propsAliases.f).toBe('foo')
    expect(bindings!.bar).toBe(BindingTypes.PROPS)
  })

  test('rewrites shorthand object defaults to explicit prop access', () => {
    const { content } = compile(
      `<script setup>
      const { foo, bar = { foo } } = defineProps(['foo', 'bar'])
      </script>`,
      { inlineTemplate: false },
    )
    expect(content).toMatch(`bar: (props) => ({ foo: props["foo"] })`)
    assertCode(content)
  })

  test('resolves sibling references through TS assertions and arrays', () => {
    const { content } = compile(
      `<script setup lang="ts">
      const {
        foo,
        bar = foo as number,
        baz = [foo],
      } = defineProps<{ foo: number; bar?: number; baz?: number[] }>()
      </script>`,
      { inlineTemplate: false },
    )
    expect(content).toMatch(
      `bar: { type: Number, required: false, default: (props) => (props["foo"] as number) }`,
    )
    expect(content).toMatch(
      `baz: { type: Array, required: false, default: (props) => ([props["foo"]]) }`,
    )
    assertCode(content)
  })

  test('keeps binding metadata stable against a same-named normal <script> binding', () => {
    const { content, bindings } = compile(
      `<script>
      const foo = 1
      export default {}
      </script>
      <script setup>
      const { foo } = defineProps(['foo'])
      </script>
      <template>{{ foo }}</template>`,
    )

    expect(bindings!.foo).toBe(BindingTypes.PROPS)
    expect(content).toMatch(`_toDisplayString(__props.foo)`)
    expect(content).not.toMatch(`_toDisplayString(foo)`)
    assertCode(content)
  })

  test('keeps aliased binding metadata stable against a same-named type import', () => {
    const { content, bindings } = compile(
      `<script setup lang="ts">
      import type { Foo } from './types'
      const { bar: Foo } = defineProps<{ bar?: string }>()
      </script>
      <template>{{ Foo }}</template>`,
    )

    expect(bindings!.Foo).toBe(BindingTypes.PROPS_ALIASED)
    expect((bindings as any).__propsAliases.Foo).toBe('bar')
    expect(content).toMatch(`_toDisplayString(__props.bar)`)
    assertCode(content)
  })

  test('reports the property path for unsupported nested patterns', () => {
    expect(() =>
      compile(`<script setup>const { a: { b } } = defineProps(['a'])</script>`),
    ).toThrow(`destructure does not support nested patterns.`)
    expect(() =>
      compile(`<script setup>const { a: { b } } = defineProps(['a'])</script>`),
    ).toThrow(`Unsupported nested destructuring path: "a.b"`)

    expect(() =>
      compile(
        `<script setup>const { a: { b = 1 } } = defineProps(['a'])</script>`,
      ),
    ).toThrow(`Unsupported nested destructuring path: "a.b"`)

    expect(() =>
      compile(
        `<script setup>const { foo: [bar] } = defineProps(['foo'])</script>`,
      ),
    ).toThrow(`Unsupported nested destructuring path: "foo[0]"`)
  })

  test('errors on direct runtime destructuring of the defineProps result with paths', () => {
    expect(() =>
      compile(
        `<script setup>
        const props = defineProps(['foo', 'bar'])
        const { foo, bar } = props
        </script>`,
      ),
    ).toThrow(`Directly destructuring the return value of defineProps()`)
    expect(() =>
      compile(
        `<script setup>
        const props = defineProps(['foo', 'bar'])
        const { foo, bar } = props
        </script>`,
      ),
    ).toThrow(`Unsupported runtime destructuring paths: foo, bar`)

    expect(() =>
      compile(
        `<script setup>
        const props = defineProps(['a'])
        const { a: { b } } = props
        </script>`,
      ),
    ).toThrow(`Unsupported runtime destructuring path: a.b`)
  })

  test('does not flag the supported compile-time props destructure', () => {
    expect(() =>
      compile(
        `<script setup>
        const { foo, bar = foo } = defineProps(['foo', 'bar'])
        </script>`,
      ),
    ).not.toThrow()
  })

  test('skips factory for function defaults in a Function union (#16104)', () => {
    const { content } = compile(
      `<script setup lang="ts">
      import { fallback } from './utils'
      const { foo = () => 1, bar = fallback, baz = {}, qux = 'qux' } = defineProps<{
        foo?: (() => number) | string
        bar?: (() => string) | null
        baz?: Function | Record<string, number>
        qux?: (() => string) | string
      }>()
      </script>`,
    )
    expect(content).toMatch(
      `foo: { type: [Function, String], required: false, default: () => 1, skipFactory: true }`,
    )
    expect(content).toMatch(
      `bar: { type: [Function, null], required: false, default: fallback, skipFactory: true }`,
    )
    expect(content).toMatch(
      `baz: { type: [Function, Object], required: false, default: () => ({}) }`,
    )
    expect(content).toMatch(
      `qux: { type: [Function, String], required: false, default: 'qux' }`,
    )
    assertCode(content)
  })

  test('output bindings are stable across recompiles', () => {
    const src = `<script setup>
      import { used } from './x'
      const { foo, bar: b = used } = defineProps(['foo', 'bar'])
      console.log(foo, b)
      </script>
      <template>{{ foo }} {{ b }}</template>`
    const first = compile(src)
    const second = compile(src)
    expect(second.content).toBe(first.content)
    expect(second.bindings).toStrictEqual(first.bindings)
  })
})
