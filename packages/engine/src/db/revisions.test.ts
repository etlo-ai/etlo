import { describe, expect, test } from 'bun:test'
import { WAREHOUSE_CATALOG } from './duckdb.ts'
import { tableDependencies } from './revisions.ts'

const known = ['models.deals', 'models.deals_won', 'models.deal', 'demo.deal', 'demo.owner']
const shop = ['models.deals', 'shop.orders', 'shop.order_items']

describe('tableDependencies', () => {
  test('a table read by its schema and name counts, whatever its case or the spaces around the dot', () => {
    expect(tableDependencies('select * from MODELS . Deals d join demo.owner o on true', known)).toEqual([
      'demo.owner',
      'models.deals',
    ])
  })

  test('a quoted schema and a quoted name read the same table as bare ones', () => {
    expect(tableDependencies('select * from "models"."deals"', known)).toEqual(['models.deals'])
  })

  test('a table whose name is a prefix of another counts only where it is named itself', () => {
    expect(tableDependencies('select * from models.deals_won', known)).toEqual(['models.deals_won'])
    expect(tableDependencies('select * from models.deal', known)).toEqual(['models.deal'])
  })

  test('a column qualified by its table still reads that table', () => {
    expect(tableDependencies('select models.deals.amount from models.deals', known)).toEqual(['models.deals'])
  })

  test('a table named only in a comment is not read', () => {
    const sql = '-- from models.deals\nselect 1 /* demo.owner */ from demo.deal'
    expect(tableDependencies(sql, known)).toEqual(['demo.deal'])
  })

  test('a table named only in an ordinary string is not read', () => {
    expect(
      tableDependencies("select 'models.deals' as label, 'it''s demo.owner' from demo.deal", known),
    ).toEqual(['demo.deal'])
  })

  test('a table named only in a dollar-quoted string is not read', () => {
    expect(tableDependencies('select $$models.deals$$, $tag$demo.owner$tag$ from demo.deal', known)).toEqual([
      'demo.deal',
    ])
  })

  test('one quoted identifier with a dot in it names another table, not schema and name', () => {
    expect(tableDependencies('select * from "models.deals"', known)).toEqual([])
  })

  test('a table named as the argument of query_table is read, alone or in a list', () => {
    expect(tableDependencies("select * from query_table('models.deals')", known)).toEqual(['models.deals'])
    expect(
      tableDependencies('select * from QUERY_TABLE([\'"demo"."owner"\', \'demo.deal\'])', known),
    ).toEqual(['demo.deal', 'demo.owner'])
  })

  test('a table named in a dollar-quoted or a double-quoted argument of query_table is read', () => {
    expect(tableDependencies('select * from query_table($$models.deals$$)', known)).toEqual(['models.deals'])
    expect(tableDependencies('select * from query_table($t$demo.owner$t$)', known)).toEqual(['demo.owner'])
    expect(tableDependencies('select * from query_table("models.deals")', known)).toEqual(['models.deals'])
    expect(tableDependencies('select * from query($$select * from demo.deal$$)', known)).toEqual([
      'demo.deal',
    ])
  })

  test('a string with a backslash-escaped quote ends where DuckDB ends it', () => {
    expect(tableDependencies("select E'can\\'t' as x from models.deals", known)).toEqual(['models.deals'])
    expect(tableDependencies("select e'\\\\' as x, 'demo.owner' from models.deals", known)).toEqual([
      'models.deals',
    ])
  })

  test('a table whose name has letters outside ASCII is read', () => {
    expect(tableDependencies('select * from shop.verkäufe', ['shop.verkäufe', 'shop.verk'])).toEqual([
      'shop.verkäufe',
    ])
  })

  test('the tables of a query run by query() are read', () => {
    expect(
      tableDependencies("select * from query('select * from models.deals where stage = ''won''')", known),
    ).toEqual(['models.deals'])
  })

  test('a table named with its catalog in front is read', () => {
    expect(tableDependencies('select count(*) from wh.shop.orders', shop)).toEqual(['shop.orders'])
    expect(tableDependencies('select * from "wh"."shop"."orders" o', shop)).toEqual(['shop.orders'])
    expect(tableDependencies('select * from warehouse.shop.orders', shop)).toEqual(['shop.orders'])
    expect(tableDependencies(`select * from ${WAREHOUSE_CATALOG}.shop.orders`, shop)).toEqual(['shop.orders'])
  })

  test('a field of a struct column named like a schema is not a table of that schema', () => {
    const sql = 'select s.models.deals as id from (select {deals: 1} as models) s'
    expect(tableDependencies(sql, shop)).toEqual([])
  })

  test('a quoted table name that holds a comment marker or an apostrophe is read', () => {
    const named = [...shop, 'shop.order/*items*/2024', "shop.o'neill -- staff"]
    expect(tableDependencies('select * from shop."order/*items*/2024"', named)).toEqual([named[3]!])
    expect(tableDependencies(`select * from shop."O'Neill -- staff" where 1 = 1`, named)).toEqual([named[4]!])
  })

  test('a quoted table name with a hyphen or a space is read, and its first word alone is not', () => {
    const named = [...shop, 'shop.order', 'shop.order-items', 'shop.my table']
    expect(tableDependencies('select * from shop."order-items"', named)).toEqual(['shop.order-items'])
    expect(tableDependencies('select * from "shop" . "My Table" t', named)).toEqual(['shop.my table'])
  })

  test('a table known only after a first ask is read by the same text', () => {
    const sql = 'select * from shop.refunds'
    expect(tableDependencies(sql, shop)).toEqual([])
    expect(tableDependencies(sql, [...shop, 'shop.refunds'])).toEqual(['shop.refunds'])
  })

  test('a known table in any case is returned as it is known', () => {
    expect(tableDependencies('SELECT * FROM Shop.Orders', ['Shop.Orders'])).toEqual(['Shop.Orders'])
  })
})
