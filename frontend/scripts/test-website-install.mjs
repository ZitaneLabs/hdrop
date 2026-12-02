import { pathToFileURL } from 'node:url'
import { chromium, expect } from '@playwright/test'

const browser = await chromium.launch()
try {
    const page = await browser.newPage({
        viewport: { width: 320, height: 720 },
        permissions: ['clipboard-read', 'clipboard-write'],
    })
    await page.goto(pathToFileURL(process.argv[2]).href)
    const install = page.locator('#install')
    const copy = install.getByRole('button', { name: 'Copy install command' })
    const quick = install.getByRole('radio', { name: 'Quick install' })
    await quick.focus()

    for (const [method, description, prerequisite] of [
        ['quick', 'without verifying', 'GitHub CLI'],
        ['verified', 'SHA-256', 'GitHub CLI'],
        ['source', 'first build', 'Install Git'],
    ]) {
        const radio = install.locator(`input[value="${method}"]`)
        await expect(radio).toBeChecked()
        await expect(install.locator('code:visible')).toHaveCount(1)
        const command = install.locator(`#${method}-command`)
        await expect(command).toBeVisible()
        await expect(install.locator('.note:visible').first()).toContainText(description)
        await expect(install.locator('.note:visible').last()).toContainText(prerequisite)
        await copy.click()
        await expect(copy).toHaveText('Copied')
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.textContent())
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
        await radio.press('ArrowRight')
        await expect(copy).toHaveText('Copy')
    }

    // The full command field also copies. If clipboard access fails, select just that command.
    await expect(quick).toBeChecked()
    await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('denied')) })
    const field = await install.locator('.command-line').boundingBox()
    await page.mouse.click(field.x + 10, field.y + field.height / 2)
    await expect(copy).toHaveText('Text selected')
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(await install.locator('#quick-command').textContent())

    await page.setViewportSize({ width: 1024, height: 768 })
    await install.getByText('From source', { exact: true }).click()
    await page.getByText('Upload', { exact: true }).click()
    await expect(page.locator('#upload-screen')).toBeVisible()
    await expect(install.locator('#source-command')).toBeVisible()
} finally {
    await browser.close()
}
