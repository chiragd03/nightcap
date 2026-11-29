import { describe, expect, it } from 'vitest'
import { pathPart } from './pathPart'

// A party title's type and id in this server's addresses and the app's routes: always one part.

describe('pathPart', () => {
  it('a usual id is as ever, an episode\'s colons too', () => {
    expect(pathPart('tt0111161')).toBe('tt0111161')
    expect(pathPart('tt0903747:5:13')).toBe('tt0903747:5:13')
    expect(pathPart('movie')).toBe('movie')
  })
  it('a stranger\'s id never steps out of its part', () => {
    const url = (type: string, id: string) => new URL(`/launcher/play/${pathPart(type)}/${pathPart(id)}.json?audio=*`, 'http://h').pathname
    expect(url('movie', '../../../launcher/profiles?')).toBe('/launcher/play/movie/..%2F..%2F..%2Flauncher%2Fprofiles%3F.json')
    expect(url('../..', 'livetv/page')).toBe('/launcher/play/..%2F../livetv%2Fpage.json')
    expect(new URL(`/watch/${pathPart('..')}/${pathPart('.')}`, 'http://h').pathname).toBe('/watch/-/-')
    expect(pathPart('../join#123456')).toBe('..%2Fjoin%23123456')
  })
})
