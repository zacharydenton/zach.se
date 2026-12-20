--------------------------------------------------------------------------------
{-# LANGUAGE OverloadedStrings #-}

import Control.Applicative
import Data.Char (isDigit)
import Data.List (isInfixOf)
import Text.Pandoc.Options
import System.FilePath
import Hakyll

--------------------------------------------------------------------------------
main :: IO ()
main = hakyllWith config $ do
    match ("static/**" .&&. complement unusedStaticPattern) $ do
        route   setRoot
        compile copyFileCompiler

    -- Tell hakyll to watch the less files
    match "assets/less/**.less" $ compile getResourceBody

    -- Compile the main less file
    -- We tell hakyll it depends on all the less files,
    -- so it will recompile it when needed
    d <- makePatternDependency "assets/less/**.less"
    rulesExtraDependencies [d] $ create ["css/main.css"] $ do
        route idRoute
        compile $ loadBody "assets/less/main.less"
            >>= makeItem
            >>= withItemBody
                (unixFilter "lessc" ["--clean-css=-s0", "--include-path=assets/less", "-"])

    match "assets/**.js" $ do
        route $ setRoot
        compile $ getResourceString
            >>= withItemBody
                (unixFilter "uglifyjs" ["--compress", "--mangle"])

    match "pages/**" $ do
        route   $ setRoot `composeRoutes` cleanURL
        compile $ compiler
            >>= renderKaTeX
            >>= loadAndApplyTemplate "templates/page.html" pageCtx
            >>= loadAndApplyTemplate "templates/default.html" pageCtx
            >>= relativizeUrls

    match allPostsPattern $ do
        route $ postRoute `composeRoutes` cleanURL
        compile $ compiler
            >>= renderKaTeX
            >>= saveSnapshot "content"
            >>= loadAndApplyTemplate "templates/post.html" postCtx
            >>= loadAndApplyTemplate "templates/default.html" postCtx
            >>= relativizeUrls

    create ["archives.html"] $ do
        route cleanURL
        compile $ do
            posts <- recentFirst =<< loadAll postPattern
            let archiveCtx =
                    listField "posts" postCtx (return posts) `mappend`
                    constField "title" "Blog" `mappend`
                    constField "excerpt" "All posts by Zach Denton." `mappend`
                    defaultContext

            makeItem ""
                >>= loadAndApplyTemplate "templates/archive.html" archiveCtx
                >>= loadAndApplyTemplate "templates/default.html" archiveCtx
                >>= relativizeUrls

    create ["travel.html"] $ do
        route cleanURL
        compile $ do
            posts <- recentFirst =<< loadAll "posts/travel/*"
            let travelCtx =
                    listField "posts" postCtx (return posts) `mappend`
                    constField "title" "Travel" `mappend`
                    constField "excerpt" "Travel stories and photos." `mappend`
                    constField "noindex" "yes" `mappend`
                    defaultContext

            makeItem ""
                >>= loadAndApplyTemplate "templates/archive.html" travelCtx
                >>= loadAndApplyTemplate "templates/default.html" travelCtx
                >>= relativizeUrls


    create ["index.html"] $ do
        route idRoute
        compile $ do
            let indexCtx =
                    constField "notitle" "yes" `mappend`
                    constField "front" "yes" `mappend`
                    constField "excerpt" "On life, the universe, and everything." `mappend`
                    defaultContext

            makeItem ""
                >>= loadAndApplyTemplate "templates/default.html" indexCtx
                >>= relativizeUrls

    -- Render RSS feed from pre-template post content snapshots
    create ["rss.xml"] $ do
        route idRoute
        compile $
            loadAllSnapshots postPattern "content"
                >>= fmap (take 10) . recentFirst
                >>= renderAtom feedConfiguration feedCtx

    match "templates/*" $ compile templateCompiler


--------------------------------------------------------------------------------
unusedStaticPattern :: Pattern
unusedStaticPattern =
    "static/katex/katex.js" .||.
    "static/katex/katex.min.js" .||.
    "static/katex/katex.css" .||.
    "static/katex/README.md" .||.
    "static/katex/contrib/**"

compiler :: Compiler (Item String)
compiler = pandocCompilerWith defaultHakyllReaderOptions writerOptions where
  writerOptions = defaultHakyllWriterOptions {
    writerHTMLMathMethod = KaTeX ""
  }

escapedExcerptField :: Context String
escapedExcerptField = field "excerpt" $ \item -> do
    mVal <- getMetadataField (itemIdentifier item) "excerpt"
    case mVal of
        Just val -> return (escapeHtml val)
        Nothing  -> empty

postCtx :: Context String
postCtx =
    dateField "date" "%B %e, %Y" `mappend`
    field "url" (fmap (maybe empty (dropFileName . toUrl)) . getRoute . itemIdentifier) `mappend`
    escapedExcerptField `mappend`
    defaultContext

pageCtx :: Context String
pageCtx =
    escapedExcerptField `mappend`
    defaultContext

feedCtx :: Context String
feedCtx =
    bodyField "description" `mappend`
    postCtx

renderKaTeX :: Item String -> Compiler (Item String)
renderKaTeX item
    | "class=\"math" `isInfixOf` itemBody item = withItemBody (unixFilter "node" ["bin/katex.js"]) item
    | otherwise = return item

postRoute :: Routes
postRoute = customRoute $ removeDate . basename

postPattern :: Pattern
postPattern = "posts/*"

allPostsPattern :: Pattern
allPostsPattern = "posts/**"

setRoot :: Routes
setRoot = customRoute stripTopDir

removeDate :: FilePath -> FilePath
removeDate fp = case fp of
    (y1:y2:y3:y4:'-':m1:m2:'-':d1:d2:'-':rest)
        | all isDigit [y1, y2, y3, y4, m1, m2, d1, d2] && not (null rest) -> rest
    _ -> fp

stripTopDir :: Identifier -> FilePath
stripTopDir = joinPath . drop 1 . splitPath . toFilePath

basename :: Identifier -> FilePath
basename = takeFileName . toFilePath

cleanURL :: Routes
cleanURL = customRoute fileToDirectory

fileToDirectory :: Identifier -> FilePath
fileToDirectory = flip combine "index.html" . dropExtension . toFilePath

config :: Configuration
config = defaultConfiguration {
        deployCommand = "bin/deploy.sh"
    }

feedConfiguration :: FeedConfiguration
feedConfiguration = FeedConfiguration {
    feedTitle = "Zach Denton",
    feedDescription = "On life, the universe, and everything.",
    feedAuthorName = "Zach Denton",
    feedAuthorEmail = "z@chdenton.com",
    feedRoot = "https://zach.se"
}
