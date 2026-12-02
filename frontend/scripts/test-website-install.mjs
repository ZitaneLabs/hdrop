import { pathToFileURL } from 'node:url'
import { chromium, expect } from '@playwright/test'

const browser = await chromium.launch()
try {
    const page = await browser.newPage({
        permissions: ['clipboard-read', 'clipboard-write'],
    })
    await page.goto(pathToFileURL(process.argv[2]).href)
    const install = page.locator('#install')
    const copy = install.getByRole('button', { name: 'Copy install command' })
    const quick = install.getByRole('radio', { name: 'Quick Install', exact: true })
    const note = install.locator('p')
    const docs = install.getByRole('link', { name: 'Installation documentation', exact: true })
    await quick.focus()

    await expect(note).toHaveCount(1)
    await expect(install.getByRole('link')).toHaveCount(1)
    await expect(docs).toHaveAttribute('href', 'https://github.com/ZitaneLabs/hdrop/blob/main/docs/installation.md')
    for (const width of [320, 1024]) {
        await page.setViewportSize({ width, height: 768 })
        for (const method of ['quick', 'verified', 'source']) {
            const radio = install.locator(`input[value="${method}"]`)
            const command = install.locator(`#${method}-command`)
            await expect(radio).toBeChecked()
            await expect(install.locator('code:visible')).toHaveCount(1)
            await expect(command).toBeVisible()
            await expect(note).toHaveText('Point your domain to your VPS and ensure TCP ports 80 and 443 are open and available. Installation documentation')
            await expect(docs).toBeVisible()
            await copy.click()
            await expect(copy).toHaveText('Copied')
            expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.textContent())
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
            await radio.press('ArrowRight')
            await expect(copy).toHaveText('Copy')
        }
    }

    // The full command field also copies. If clipboard access fails, select just that command.
    await expect(quick).toBeChecked()
    await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('denied')) })
    const field = await install.locator('.command-line').boundingBox()
    await page.mouse.click(field.x + 10, field.y + field.height / 2)
    await expect(copy).toHaveText('Text selected')
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(await install.locator('#quick-command').textContent())

    await install.getByText('From Source', { exact: true }).click()
    await page.getByText('Upload', { exact: true }).click()
    await expect(page.locator('#upload-screen')).toBeVisible()
    await expect(install.locator('#source-command')).toBeVisible()
} finally {
    await browser.close()
}
