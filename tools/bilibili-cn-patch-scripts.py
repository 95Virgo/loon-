import re,sys
HOSTS='["upos-sz-mirrorcos.bilivideo.com","upos-sz-mirrorali.bilivideo.com","upos-sz-mirrorhwo1.bilivideo.com","upos-sz-mirrorcoso1.bilivideo.com","upos-sz-mirroralio1.bilivideo.com","upos-sz-mirror14b.bilivideo.com"]'
EXTRA='"upos-sz-mirrorhwo1.bilivideo.com","upos-sz-mirror14b.bilivideo.com"'
for fn in sys.argv[1:]:
    s=open(fn,encoding='utf-8').read()
    if 'mirrorhwo1' in s:
        print(fn,'already'); continue
    # upstream >=2026-12-25: MCDN_IMMUTABLE 自行换 mirror host，往其 host 列表补 hwo1/14b
    if 'MCDN_IMMUTABLE' in s:
        pat=re.compile(r'(\w+=\["upos-[^"]*"(?:,"upos-[^"]*")*)(\])')
        s2,n=pat.subn(lambda m: m.group(1)+','+EXTRA+m.group(2),s,count=1)
        assert n==1, fn
        open(fn,'w',encoding='utf-8').write(s2)
        print(fn,'patched-mcdn'); continue
    pat=re.compile(r'(\[(\w+),\.\.\.(\w+)\]=.*?\.sort\(.*?\)\.map\(.*?;)(\w+\?\()')
    def repl(m):
        v,b=m.group(2),m.group(3)
        code=(f'try{{let __u=new URL({v});if(__u.pathname.startsWith("/upgcxcode/"))'
              f'{HOSTS}.forEach(__h=>{{let __x=new URL({v});__x.protocol="https:";__x.port="";__x.host=__h;'
              f'if(__x.href!=={v}&&!{b}.includes(__x.href)){b}.push(__x.href)}})}}catch(__e){{}}')
        return m.group(1)+code+m.group(4)
    s2,n=pat.subn(repl,s,count=1)
    assert n==1, fn
    open(fn,'w',encoding='utf-8').write(s2)
    print(fn,'patched')
